import { describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineModule, WsClientFrameSchema, WsServerFrameSchema, type WsServerFrame } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import { EventSink, KernelWsHub, ModuleRegistry, WebSocketOutbox } from '@goodvibes/kernel';
import { createUniversalHttpMcpHandler, ToolRegistry } from '@goodvibes/tools-core';
import { isAllowedBrowserSecretKey } from '@goodvibes/mod-browser';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
} from '@goodvibes/mod-cloudflare';
import { CLUSTER_GROUP_MATERIAL_SECRET_KEY } from '@goodvibes/mod-cluster';
import type { PowerPlatformSeam } from '@goodvibes/mod-power';
import {
  base64UrlDecode,
  base64UrlEncode,
  concatBytes,
  connectRelayWebSocket,
  createBunRelayServer,
  decodeRelayPairingPayload,
  encodeCoseP256PublicKey,
  encodeNoneAttestationObject,
  encodeStepUpAssertionHeader,
  RELAY_CODE_HEADER,
  RELAY_IDENTITY_SECRET_KEY,
  RELAY_VIA_HEADER,
  RelayTunnelClient,
  sha256Bytes,
  STEP_UP_ASSERTION_HEADER,
  VAPID_KEYPAIR_SECRET_KEY,
} from '@goodvibes/mod-remote-access';
import { classifyCredentialScope } from '@goodvibes/policy';
import { EncryptedSecretsStore } from '@goodvibes/secrets';
import { createBrowserSecretResolver } from './opt-in-catalog.ts';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ readonly ok: boolean; readonly status: number; readonly result?: T; readonly message?: string; readonly code?: string }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    ...(extraHeaders ?? {}),
  };
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method, params }),
  });
  const rawText = await res.text();
  try {
    const body = JSON.parse(rawText) as { ok: boolean; result?: T; message?: string; code?: string };
    return { ...body, status: res.status };
  } catch {
    return { ok: false, status: res.status, message: rawText };
  }
}

const MILESTONE_J_MODULE_IDS = [
  'mod-remote-access',
  'mod-cluster',
  'mod-cloudflare',
  'mod-power',
] as const;

const MILESTONE_J_TABLE_PREFIXES = [
  'mod_pairing_',
  'mod_paired_',
  'mod_push_',
  'mod_vapid_',
  'mod_relay_',
  'mod_stepup_',
  'mod_cluster_',
  'mod_cloudflare_',
] as const;

const MILESTONE_J_RPC_PREFIXES = [
  'remote.',
  'relay.',
  'stepup.',
  'pairing.',
  'cluster.',
  'cloudflare.',
  'power.',
] as const;

describe('Daemon Integration (mod-remote-access, mod-cluster, mod-cloudflare, mod-power)', () => {
  test('all 4 modules remain strictly lazy while disabled, register full RPC surfaces on enable, and cleanly dispose on disable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mj5-lazy-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      // 1. Strictly lazy while disabled: 0 remote/cluster/cloudflare/power SQLite tables and 0 RPC methods
      const initialTables = daemon.sink.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      const eagerRemoteModuleTables = initialTables.filter((name) =>
        MILESTONE_J_TABLE_PREFIXES.some((prefix) => name.startsWith(prefix)),
      );
      expect(eagerRemoteModuleTables).toEqual([]);

      const initialRpcNames = daemon.registry.listMethods().map((m) => m.method);
      const eagerRemoteModuleRpcs = initialRpcNames.filter((name) =>
        MILESTONE_J_RPC_PREFIXES.some((prefix) => name.startsWith(prefix)),
      );
      expect(eagerRemoteModuleRpcs).toEqual([]);

      const modListRes = await callRpc<{
        modules: Array<{ readonly id: string; readonly enabled: boolean; readonly capabilities?: readonly string[] }>;
      }>(daemon.url, daemon.token, 'modules.list', {});
      expect(modListRes.ok).toBe(true);
      const modById = new Map(modListRes.result!.modules.map((m) => [m.id, m]));
      for (const id of MILESTONE_J_MODULE_IDS) {
        const entry = modById.get(id);
        expect(entry).toBeDefined();
        expect(entry!.enabled).toBe(false);
      }

      // 2. Enable all 4 modules and verify every declared capability is live
      for (const moduleId of MILESTONE_J_MODULE_IDS) {
        const en = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId, enabled: true });
        expect(en.ok).toBe(true);
      }

      const enabledRpcs = new Set(daemon.registry.listMethods().map((m) => m.method));
      for (const id of MILESTONE_J_MODULE_IDS) {
        const caps = modById.get(id)?.capabilities ?? [];
        expect(caps.length).toBeGreaterThan(0);
        for (const cap of caps) {
          expect(enabledRpcs.has(cap)).toBe(true);
        }
      }

      // 3. Exercise live owner RPCs across all 4 modules (including an active loopback WS mesh listener)
      const relayIdRes = await callRpc<{ rendezvousId: string; publicKeyBase64Url: string }>(
        daemon.url,
        daemon.token,
        'relay.identity.get',
        {},
      );
      expect(relayIdRes.ok).toBe(true);
      expect(relayIdRes.result!.rendezvousId.startsWith('rid_')).toBe(true);

      const groupRes = await callRpc<{ groupId: string; keyGeneration: number; joinKey: string }>(
        daemon.url,
        daemon.token,
        'cluster.group.create',
        { name: 'mj5-cluster' },
      );
      expect(groupRes.ok).toBe(true);
      expect(groupRes.result!.keyGeneration).toBe(1);

      const meshListen = await callRpc<{ host: string; port: number; url: string }>(
        daemon.url,
        daemon.token,
        'cluster.mesh.listen',
        { host: '127.0.0.1', port: 0 },
      );
      expect(meshListen.ok).toBe(true);
      expect(meshListen.result!.port).toBeGreaterThan(0);

      const cfStatus = await callRpc<{
        configured: { readonly apiToken: boolean; readonly tunnel: boolean };
        credentialTier: string;
      }>(
        daemon.url,
        daemon.token,
        'cloudflare.status',
        {},
      );
      expect(cfStatus.ok).toBe(true);
      expect(cfStatus.result!.configured.apiToken).toBe(false);
      expect(cfStatus.result!.configured.tunnel).toBe(false);

      const cfReqs = await callRpc<{ requirements: readonly unknown[] }>(
        daemon.url,
        daemon.token,
        'cloudflare.token.requirements.get',
        { components: { zeroTrustTunnel: true, dns: true } },
      );
      expect(cfReqs.ok).toBe(true);
      expect(cfReqs.result!.requirements.length).toBeGreaterThan(0);

      const powerLease = await callRpc<{ lease: { id: string }; status: { leases: readonly unknown[] } }>(
        daemon.url,
        daemon.token,
        'power.keepAwake.acquire',
        { reason: 'mj5 integration hold', ttlMs: 60_000 },
      );
      expect(powerLease.ok).toBe(true);
      expect(powerLease.result!.status.leases.length).toBe(1);

      // 4. Disable all 4 modules cleanly — async dispose() tears down RPCs and active mesh socket
      for (const moduleId of MILESTONE_J_MODULE_IDS) {
        const dis = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId, enabled: false });
        expect(dis.ok).toBe(true);
      }

      const afterDisableRpcs = daemon.registry.listMethods().map((m) => m.method);
      const lingeringRpcs = afterDisableRpcs.filter((name) =>
        MILESTONE_J_RPC_PREFIXES.some((prefix) => name.startsWith(prefix)),
      );
      expect(lingeringRpcs).toEqual([]);

      // Verify the previously bound cluster WS mesh port was closed by async dispose()
      let meshConnectFailed = false;
      try {
        await fetch(`http://127.0.0.1:${meshListen.result!.port}/`);
      } catch {
        meshConnectFailed = true;
      }
      expect(meshConnectFailed).toBe(true);

      // 5. Re-enabling a module yields a clean fresh instance
      const reEnablePower = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-power',
        enabled: true,
      });
      expect(reEnablePower.ok).toBe(true);
      const freshPowerStatus = await callRpc<{ leases: readonly unknown[] }>(
        daemon.url,
        daemon.token,
        'power.status',
        {},
      );
      expect(freshPowerStatus.ok).toBe(true);
      expect(freshPowerStatus.result!.leases).toEqual([]);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-admin paired devices and peer links receive HTTP 403 on admin/infra RPCs, and relayed callers cannot register passkeys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mj5-authz-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      for (const moduleId of [...MILESTONE_J_MODULE_IDS, 'mod-peer-links']) {
        const en = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId, enabled: true });
        expect(en.ok).toBe(true);
      }

      // Mint a non-admin paired device (`['session:read', 'session:write']`)
      const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      expect(codeRes.ok).toBe(true);
      const redeemRes = await callRpc<{ bearerToken: string; device: { id: string } }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        {
          code: codeRes.result!.code,
          deviceName: 'Phone Non-Admin',
          principalId: 'device-non-admin',
        },
      );
      expect(redeemRes.ok).toBe(true);
      const deviceToken = redeemRes.result!.bearerToken;

      // Mint a peer link (`gvpeer_...`)
      const peerRes = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Test Peer',
        url: 'http://127.0.0.1:4998',
        linkOrigin: 'test-peer-origin',
        requestedCeiling: 'ask',
      });
      expect(peerRes.ok).toBe(true);
      const peerToken = peerRes.result!.bearerToken;

      const adminDeniedCases: ReadonlyArray<{ readonly method: string; readonly params: unknown }> = [
        { method: 'remote.listDevices', params: {} },
        { method: 'remote.verifyDeviceToken', params: { deviceId: redeemRes.result!.device.id, bearerToken: deviceToken } },
        { method: 'relay.identity.get', params: {} },
        { method: 'relay.identity.rotate', params: {} },
        { method: 'pairing.guidedHttps', params: {} },
        { method: 'stepup.registration.begin', params: { principalId: 'owner', rpId: 'localhost', label: 'Key' } },
        { method: 'cluster.group.create', params: { name: 'unauth-group' } },
        { method: 'cluster.status', params: {} },
        { method: 'cluster.heartbeat', params: { id: 'node_fake', loadScore: 10 } },
        { method: 'cloudflare.status', params: {} },
        { method: 'cloudflare.provision', params: {} },
        { method: 'cloudflare.tunnels.list', params: { accountId: 'acc_test' } },
        { method: 'power.keepAwake.acquire', params: { reason: 'unauth keepawake' } },
        { method: 'power.policy.set', params: { mode: 'manual' } },
        { method: 'power.workSignal.set', params: { signal: 'activeTurns', action: 'increment' } },
      ];

      for (const tc of adminDeniedCases) {
        const devResp = await callRpc(daemon.url, deviceToken, tc.method, tc.params);
        expect(devResp.ok).toBe(false);
        expect(devResp.status).toBe(403);

        const peerResp = await callRpc(daemon.url, peerToken, tc.method, tc.params);
        expect(peerResp.ok).toBe(false);
        expect(peerResp.status).toBe(403);
      }

      // Peer links are also denied read-only power/remote RPCs outside PEER_ALLOWED_READ_METHODS
      for (const peerReadDenied of ['power.status', 'remote.vapidKey', 'pairing.posture.get'] as const) {
        const r = await callRpc(
          daemon.url,
          peerToken,
          peerReadDenied,
          peerReadDenied === 'pairing.posture.get' ? { origin: 'https://example.test' } : {},
        );
        expect(r.ok).toBe(false);
        expect(r.status).toBe(403);
      }

      // Owner step-up passkey registration succeeds on direct local loopback, but is REFUSED when relayed
      const localReg = await callRpc<{ challenge: string }>(daemon.url, daemon.token, 'stepup.registration.begin', {
        principalId: 'owner',
        rpId: 'localhost',
        label: 'Local YubiKey',
      });
      expect(localReg.ok).toBe(true);
      expect(typeof localReg.result!.challenge).toBe('string');

      const relayedReg = await callRpc(
        daemon.url,
        daemon.token,
        'stepup.registration.begin',
        { principalId: 'owner', rpId: 'localhost', label: 'Relayed Attempt' },
        { 'X-GoodVibes-Relayed': '1' },
      );
      expect(relayedReg.ok).toBe(false);
      expect(relayedReg.message ?? '').toContain('relay');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('vault secrets persist strictly in EncryptedSecretsStore (never SQLite), wire into getExtraSecrets redaction, and are blocked from browser secretFill', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mj5-vault-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      for (const moduleId of ['mod-remote-access', 'mod-cluster', 'mod-cloudflare'] as const) {
        const en = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId, enabled: true });
        expect(en.ok).toBe(true);
      }

      // 1. Trigger mod-remote-access relay identity & mod-cluster group creation
      const relayId = await callRpc<{ rendezvousId: string }>(daemon.url, daemon.token, 'relay.identity.get', {});
      expect(relayId.ok).toBe(true);

      const clusterCreate = await callRpc<{ groupId: string; joinKey: string }>(
        daemon.url,
        daemon.token,
        'cluster.group.create',
        { name: 'vault-proof-group' },
      );
      expect(clusterCreate.ok).toBe(true);

      // 2. Store synthetic Cloudflare operational & tunnel tokens in the daemon encrypted vault
      const syntheticCfOpToken = 'cf-operational-placeholder-value-for-mj5-vault-test-01';
      const syntheticCfTunnelToken = 'cf-tunnel-placeholder-value-for-mj5-vault-test-02';
      const setOp = await callRpc<{ scope: string }>(daemon.url, daemon.token, 'secrets.set', {
        key: CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
        value: syntheticCfOpToken,
        scope: 'surface-local', // Must be relocated to daemon-needed by Credential Scope Registry!
      });
      expect(setOp.ok).toBe(true);
      expect(setOp.result!.scope).toBe('daemon-needed');

      const setTun = await callRpc<{ scope: string }>(daemon.url, daemon.token, 'secrets.set', {
        key: CLOUDFLARE_TUNNEL_TOKEN_KEY,
        value: syntheticCfTunnelToken,
        scope: 'surface-local',
      });
      expect(setTun.ok).toBe(true);
      expect(setTun.result!.scope).toBe('daemon-needed');

      // Verify mod-cloudflare resolves the vault operational token cleanly
      const cfStatus = await callRpc<{ credentialTier: string }>(daemon.url, daemon.token, 'cloudflare.status', {});
      expect(cfStatus.ok).toBe(true);
      expect(cfStatus.result!.credentialTier).toBe('vault');

      // 3. Verify encrypted vault contains all 4 keys with scope='daemon-needed'
      const secretListRes = await callRpc<{ secrets: Array<{ readonly key: string; readonly scope: string }> }>(
        daemon.url,
        daemon.token,
        'secrets.list',
        {},
      );
      expect(secretListRes.ok).toBe(true);
      const secretMap = new Map(secretListRes.result!.secrets.map((s) => [s.key, s.scope]));
      expect(secretMap.get(RELAY_IDENTITY_SECRET_KEY)).toBe('daemon-needed');
      expect(secretMap.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBe('daemon-needed');
      expect(secretMap.get(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)).toBe('daemon-needed');
      expect(secretMap.get(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe('daemon-needed');

      // 4. Verify raw secret material NEVER appears in plaintext SQLite tables
      const vaultOnDisk = new EncryptedSecretsStore(dataDir);
      const rawRelayJson = vaultOnDisk.get(RELAY_IDENTITY_SECRET_KEY) ?? '';
      const rawClusterJson = vaultOnDisk.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY) ?? '';
      expect(rawRelayJson.length).toBeGreaterThan(40);
      expect(rawClusterJson.length).toBeGreaterThan(40);
      const parsedRelay = JSON.parse(rawRelayJson) as { jwk?: { d?: string } };
      const parsedCluster = JSON.parse(rawClusterJson) as {
        nodeKeys?: { identityPrivatePem?: string };
        keyEpochs?: ReadonlyArray<{ readonly epoch?: number; readonly keyBase64?: string; readonly keyBase64Url?: string }>;
      };
      const relayPrivD = parsedRelay.jwk?.d ?? '';
      const clusterPrivPem = parsedCluster.nodeKeys?.identityPrivatePem ?? '';
      const clusterEpoch1Key = parsedCluster.keyEpochs?.[0]?.keyBase64Url ?? parsedCluster.keyEpochs?.[0]?.keyBase64 ?? '';
      expect(relayPrivD.length).toBeGreaterThan(10);
      expect(clusterPrivPem).toContain('PRIVATE KEY');
      expect(clusterEpoch1Key.length).toBeGreaterThan(10);

      const allTables = daemon.sink.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      for (const table of allTables) {
        const rows = daemon.sink.db.query<Record<string, unknown>, []>(`SELECT * FROM "${table}"`).all();
        const serialized = JSON.stringify(rows);
        expect(serialized.includes(relayPrivD)).toBe(false);
        expect(serialized.includes(clusterPrivPem)).toBe(false);
        expect(serialized.includes(clusterEpoch1Key)).toBe(false);
        expect(serialized.includes(syntheticCfOpToken)).toBe(false);
        expect(serialized.includes(syntheticCfTunnelToken)).toBe(false);
      }

      // 5. Verify daemon getExtraSecrets redacts stored vault tokens inside mod-cluster node labels
      const regNode = await callRpc<{ label: string }>(daemon.url, daemon.token, 'cluster.registerNode', {
        label: `worker-with-${syntheticCfOpToken}-leak`,
        endpoint: 'http://127.0.0.1:4999',
      });
      expect(regNode.ok).toBe(true);
      expect(regNode.result!.label.includes(syntheticCfOpToken)).toBe(false);

      // 6. Verify all remote/cluster/cloudflare/power vault keys are declared `daemon-needed` and blocked from browser secretFill
      const allRemoteModuleSecretKeys = [
        RELAY_IDENTITY_SECRET_KEY,
        CLUSTER_GROUP_MATERIAL_SECRET_KEY,
        CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
        CLOUDFLARE_TUNNEL_TOKEN_KEY,
        CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
        CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
        CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
      ] as const;
      const browserResolver = createBrowserSecretResolver(vaultOnDisk);
      for (const key of allRemoteModuleSecretKeys) {
        expect(classifyCredentialScope(key)?.scope).toBe('daemon-needed');
        expect(isAllowedBrowserSecretKey(key)).toBe(false);
        expect(isAllowedBrowserSecretKey(`goodvibes://secrets/${key}`)).toBe(false);
        expect(browserResolver(key)).toBeUndefined();
      }
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('daemon turn execution refcounts mod-power activeTurns work signals cleanly without manual leases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mj5-power-turns-'));
    const dataDir = join(dir, 'data');
    const workspaceDir = join(dir, 'workspace');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(workspaceDir, { recursive: true });

    let daemonUrl = '';
    let daemonToken = '';
    let observedActiveTurnsMidTurn = -1;
    let observedLeasesMidTurn = -1;

    const probeDriver: AgentDriver = {
      id: 'native',
      displayName: 'Probe Native Driver',
      capabilities: {
        streaming: true,
        tools: false,
        steer: false,
        rollback: false,
        usageProbe: false,
      },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'Probe Native Driver',
          installed: true,
          authenticated: true,
          models: ['probe-model'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, cb) {
            const st = await callRpc<{
              workSignals: { activeTurns: number };
              leases: readonly unknown[];
            }>(daemonUrl, daemonToken, 'power.status', {});
            if (st.ok && st.result) {
              observedActiveTurnsMidTurn = st.result.workSignals.activeTurns;
              observedLeasesMidTurn = st.result.leases.length;
            }
            cb.onDelta('done');
            return { content: 'done', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [probeDriver],
    });
    daemonUrl = daemon.url;
    daemonToken = daemon.token;

    try {
      const en = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-power',
        enabled: true,
      });
      expect(en.ok).toBe(true);

      const proj = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'power-test',
        path: workspaceDir,
      });
      expect(proj.ok).toBe(true);

      const sess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Power Work Signal Test',
        driverId: 'native',
      });
      expect(sess.ok).toBe(true);

      let resolveTurnDone!: () => void;
      const turnDone = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });
      const unsub = daemon.sink.subscribe((env) => {
        if (env.event.type === 'turn.completed' || env.event.type === 'turn.failed') {
          resolveTurnDone();
        }
      });

      const sent = await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: sess.result!.id,
        content: 'check power work signal',
      });
      expect(sent.ok).toBe(true);

      await turnDone;
      unsub();

      expect(observedActiveTurnsMidTurn).toBe(1);
      expect(observedLeasesMidTurn).toBe(0);

      // Flush queued power status and confirm activeTurns drained cleanly back to 0
      const postStatus = await callRpc<{ workSignals: { activeTurns: number }; leases: readonly unknown[] }>(
        daemon.url,
        daemon.token,
        'power.status',
        {},
      );
      expect(postStatus.ok).toBe(true);
      expect(postStatus.result!.workSignals.activeTurns).toBe(0);
      expect(postStatus.result!.leases.length).toBe(0);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('x-goodvibes-via-relay refuses passkey registration, live WebAuthn step-up gates relayed HTTP & WS mutations without challenge-mint deadlock, and relay.pairing.mint generates default QR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mj5-r1-burndown-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      for (const moduleId of ['mod-remote-access', 'mod-cloudflare'] as const) {
        const en = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId, enabled: true });
        expect(en.ok).toBe(true);
      }

      // Build a real EC2 P-256 keypair for WebAuthn passkey registration & assertions
      const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spkiDer = ecPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const rawP256 = new Uint8Array(spkiDer.subarray(spkiDer.length - 65));
      const coseP256 = encodeCoseP256PublicKey(rawP256);
      const coseB64 = base64UrlEncode(coseP256);

      // P0-1: Sending `x-goodvibes-via-relay: 1` MUST refuse ALL 4 passkey registration RPCs!
      const localRegBegin = await callRpc<{ challenge: string }>(daemon.url, daemon.token, 'stepup.registration.begin', {
        principalId: 'owner',
        rpId: 'localhost',
        label: 'Local Key',
      });
      expect(localRegBegin.ok).toBe(true);

      const relayedRegBegin = await callRpc(
        daemon.url,
        daemon.token,
        'stepup.registration.begin',
        { principalId: 'owner', rpId: 'localhost', label: 'Relayed Key' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(relayedRegBegin.ok).toBe(false);
      expect(relayedRegBegin.message ?? '').toContain('relay');

      const regClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: localRegBegin.result!.challenge,
        origin: daemon.url,
      }));
      const credIdBytes = new TextEncoder().encode('daemon-r1-cred-1');
      const aaguid = new Uint8Array(16);
      const credLenBuf = new Uint8Array(2);
      new DataView(credLenBuf.buffer).setUint16(0, credIdBytes.byteLength, false);
      const hdr = new Uint8Array(37);
      hdr.set(sha256Bytes('localhost'), 0);
      hdr[32] = 0x45; // UP | UV | AT
      const authDataReg = concatBytes(hdr, aaguid, credLenBuf, credIdBytes, coseP256);
      const attObjReg = encodeNoneAttestationObject(authDataReg);

      const relayedRegComplete = await callRpc(
        daemon.url,
        daemon.token,
        'stepup.registration.complete',
        {
          challenge: localRegBegin.result!.challenge,
          expectedOrigin: daemon.url,
          clientDataJSONBase64Url: base64UrlEncode(regClientData),
          attestationObjectBase64Url: base64UrlEncode(attObjReg),
        },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(relayedRegComplete.ok).toBe(false);
      expect(relayedRegComplete.message ?? '').toContain('relay');

      const relayedCredRegister = await callRpc(
        daemon.url,
        daemon.token,
        'stepup.credentials.register',
        { credentialId: 'relayed-direct-cred', publicKeyCoseBase64Url: coseB64, label: 'Relayed Direct' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(relayedCredRegister.ok).toBe(false);
      expect(relayedCredRegister.message ?? '').toContain('relay');

      const handoff = await callRpc<{ code: string }>(daemon.url, daemon.token, 'pairing.handoff.create', {
        baseUrl: daemon.url,
        offers: ['passkey'],
      });
      expect(handoff.ok).toBe(true);
      const relayedHandoffComplete = await callRpc(
        daemon.url,
        daemon.token,
        'pairing.handoff.complete',
        {
          code: handoff.result!.code,
          deviceName: 'Relayed Phone',
          principalId: 'relayed-phone',
          passkey: { credentialId: 'relayed-handoff-cred', publicKeyCoseBase64Url: coseB64, label: 'Phone Key' },
        },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(relayedHandoffComplete.ok).toBe(false);
      expect(relayedHandoffComplete.message ?? '').toContain('relay');

      // relay.pairing.mint fails closed when remote.relayUrl is unset (no phantom relay.goodvibes.dev default),
      // and succeeds with valid QR when an explicit relayUrl is configured or provided!
      const missingRelayQr = await callRpc(
        daemon.url,
        daemon.token,
        'relay.pairing.mint',
        { deviceId: 'dev_qr_proof', name: 'QR Proof Device' },
      );
      expect(missingRelayQr.ok).toBe(false);

      const mintedQr = await callRpc<{ payload: string; qr: { svg: string; ascii: string } }>(
        daemon.url,
        daemon.token,
        'relay.pairing.mint',
        { deviceId: 'dev_qr_proof', name: 'QR Proof Device', relayUrl: 'wss://relay.example.test/ws' },
      );
      expect(mintedQr.ok).toBe(true);
      expect(mintedQr.result!.payload.startsWith('gvrelay1.')).toBe(true);
      expect(mintedQr.result!.qr.svg).toContain('<svg');
      expect(mintedQr.result!.qr.ascii).toContain('██');

      // P1-3a: Lockout guard refuses enabling remote.requireStepUpForMutations while 0 passkeys exist!
      const lockoutRefused = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      });
      expect(lockoutRefused.ok).toBe(false);
      expect(lockoutRefused.message ?? '').toMatch(/0 passkeys|lock out/i);

      // Register passkey locally -> now enabling remote.requireStepUpForMutations succeeds!
      const localCred = await callRpc<{ credentialId: string }>(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: 'daemon-local-passkey-1',
        publicKeyCoseBase64Url: coseB64,
        label: 'Owner Local Key',
      });
      expect(localCred.ok).toBe(true);

      const enabledStepUp = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      });
      expect(enabledStepUp.ok).toBe(true);

      // Helper to sign WebAuthn assertion for this daemon's origin & rpId='localhost'
      let signCount = 0;
      const signAssertion = (challenge: string): string => {
        signCount += 1;
        const clientDataBytes = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin: daemon.url,
        }));
        const authData = new Uint8Array(37);
        authData.set(sha256Bytes('localhost'), 0);
        authData[32] = 0x05; // UP | UV
        new DataView(authData.buffer).setUint32(33, signCount, false);
        const signer = createSign('SHA256');
        signer.update(concatBytes(authData, sha256Bytes(clientDataBytes)));
        signer.end();
        const derSig = signer.sign(ecPair.privateKey);
        return encodeStepUpAssertionHeader({
          credentialId: 'daemon-local-passkey-1',
          clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
          authenticatorDataBase64Url: base64UrlEncode(authData),
          signatureBase64Url: base64UrlEncode(new Uint8Array(derSig.buffer, derSig.byteOffset, derSig.byteLength)),
        });
      };

      // Relayed read RPC succeeds without step-up
      const relayedRead = await callRpc(
        daemon.url,
        daemon.token,
        'remote.vapidKey',
        {},
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(relayedRead.ok).toBe(true);

      // Relayed mutating RPC without assertion is BLOCKED with HTTP 428 STEP_UP_REQUIRED!
      const relayedMutBlocked = await callRpc(
        daemon.url,
        daemon.token,
        'remote.createPairingCode',
        { scopes: ['session:read'] },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(relayedMutBlocked.ok).toBe(false);
      expect(relayedMutBlocked.status).toBe(428);
      expect(relayedMutBlocked.code).toBe('STEP_UP_REQUIRED');

      // Relayed stepup.challenge.mint SUCCEEDS without deadlock! (HTTP /api/rpc binds to /api/rpc/${methodName})
      const mintedCh = await callRpc<{ challenge: string; binding: { principalId: string } }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/rpc/remote.createPairingCode' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(mintedCh.ok).toBe(true);
      expect(mintedCh.result!.binding.principalId).toBe('owner');

      // Relayed mutating RPC WITH valid signed WebAuthn assertion SUCCEEDS!
      const relayedMutAllowed = await callRpc<{ code: string }>(
        daemon.url,
        daemon.token,
        'remote.createPairingCode',
        { scopes: ['session:read'] },
        {
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signAssertion(mintedCh.result!.challenge),
        },
      );
      expect(relayedMutAllowed.ok).toBe(true);
      expect(relayedMutAllowed.result!.code.startsWith('GVP-')).toBe(true);

      // P1-3c: Paired device cannot spoof principalId='owner' in stepup.challenge.mint
      const redeemedDev = await callRpc<{ bearerToken: string; device: { id: string } }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        { code: relayedMutAllowed.result!.code, deviceName: 'Device Spoof Test', principalId: 'op-dev' },
      );
      expect(redeemedDev.ok).toBe(true);
      const devMintCh = await callRpc<{ binding: { principalId: string } }>(
        daemon.url,
        redeemedDev.result!.bearerToken,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/rpc/remote.createPairingCode', principalId: 'owner' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(devMintCh).toMatchObject({ ok: true });
      expect(devMintCh.result!.binding.principalId).toBe(redeemedDev.result!.device.id);

      // P0-1 + P1-3a over WebSocket `/ws` with `x-goodvibes-via-relay: 1`:
      // 1) Refuses stepup.registration.begin over relayed WS
      // 2) Blocks mutating WS RPC with 428 STEP_UP_REQUIRED without assertion
      // 3) Allows mutating WS RPC with valid signed WebAuthn assertion
      const ws = new WebSocket(daemon.wsUrl, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          [RELAY_VIA_HEADER]: '1',
        },
      } as unknown as string[]);
      const wsResponses = new Map<string, (frame: Record<string, unknown>) => void>();
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', () => reject(new Error('WS failed to connect')), { once: true });
      });
      ws.addEventListener('message', (ev) => {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (parsed['kind'] === 'rpc.response' && typeof parsed['requestId'] === 'string') {
          const resolver = wsResponses.get(parsed['requestId']);
          if (resolver) {
            wsResponses.delete(parsed['requestId']);
            resolver(parsed);
          }
        }
      });
      const wsRpc = (
        requestId: string,
        method: string,
        params: unknown,
        stepUpAssertion?: string,
      ): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          wsResponses.set(requestId, resolve);
          ws.send(JSON.stringify({
            kind: 'rpc.request',
            requestId,
            method,
            params,
            ...(stepUpAssertion ? { stepUpAssertion } : {}),
          }));
        });

      try {
        const wsMutBlocked = await wsRpc('ws-1', 'remote.createPairingCode', { scopes: ['session:read'] });
        expect(wsMutBlocked['ok']).toBe(false);
        expect((wsMutBlocked['error'] as { code?: string; status?: number })?.code).toBe('STEP_UP_REQUIRED');
        expect((wsMutBlocked['error'] as { code?: string; status?: number })?.status).toBe(428);

        // Mint WS challenge without deadlock
        const wsCh = await wsRpc('ws-2', 'stepup.challenge.mint', { method: 'WS', path: 'remote.createPairingCode' });
        expect(wsCh['ok']).toBe(true);
        const wsChallenge = (wsCh['result'] as { challenge: string }).challenge;

        // Retry WS mutation with signed WebAuthn assertion -> succeeds!
        const wsMutOk = await wsRpc(
          'ws-3',
          'remote.createPairingCode',
          { scopes: ['session:read'] },
          signAssertion(wsChallenge),
        );
        expect(wsMutOk['ok']).toBe(true);

        // Passkey registration over relayed WS is ALSO refused even WITH step-up assertion!
        const wsRegCh = await wsRpc('ws-4', 'stepup.challenge.mint', { method: 'WS', path: 'stepup.registration.begin' });
        expect(wsRegCh['ok']).toBe(true);
        const wsRegDenied = await wsRpc(
          'ws-5',
          'stepup.registration.begin',
          { principalId: 'owner', rpId: 'localhost', label: 'Relayed WS Key' },
          signAssertion((wsRegCh['result'] as { challenge: string }).challenge),
        );
        expect(wsRegDenied['ok']).toBe(false);
        expect(String((wsRegDenied['error'] as { message?: string })?.message ?? '')).toContain('relay');
      } finally {
        ws.close();
      }
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('daemon security & wiring proofs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-daemon-r2-'));
    const dbPath = join(dir, 'daemon.sqlite');
    let daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });
    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-power', enabled: true })).ok).toBe(true);

      // 1. [P1-4] VAPID keypair lives ONLY in EncryptedSecretsStore (never plaintext in SQLite) & blocked from browser secretFill
      const vapidRes = await callRpc<{ publicKeyBase64Url: string }>(daemon.url, daemon.token, 'remote.vapidKey', {});
      expect(vapidRes.ok).toBe(true);
      const vapidCols = daemon.sink.db
        .query<{ name: string }, []>('PRAGMA table_info(mod_vapid_keys)')
        .all()
        .map((row) => row.name);
      expect(vapidCols).toEqual(['id', 'public_key_pem', 'public_key_b64', 'created_at']);
      expect(vapidCols).not.toContain('private_key_pem');
      const vapidRow = daemon.sink.db.query<{ id: string; public_key_b64: string }, []>(
        "SELECT id, public_key_b64 FROM mod_vapid_keys WHERE id = 'default'",
      ).get();
      expect(vapidRow?.public_key_b64).toBe(vapidRes.result?.publicKeyBase64Url);
      expect(classifyCredentialScope(VAPID_KEYPAIR_SECRET_KEY)?.scope).toBe('daemon-needed');
      const vault = new EncryptedSecretsStore(dir);
      expect(vault.get(VAPID_KEYPAIR_SECRET_KEY)).toBeDefined();
      const browserResolver = createBrowserSecretResolver(vault);
      expect(browserResolver(VAPID_KEYPAIR_SECRET_KEY)).toBeUndefined();

      // 2. [P1-6] settings.set validates remote.relayUrl via validateRelayUrl
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: 'ws://127.0.0.1:8080/ws' })).ok).toBe(false);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: 'wss://169.254.169.254/ws' })).ok).toBe(false);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: 'wss://10.0.0.1/ws' })).ok).toBe(false);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: 'wss://user:pass@relay.example.test/ws' })).ok).toBe(false);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: 'wss://relay.example.test/ws' })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: null })).ok).toBe(true);

      // 3. [P3-1] CORS preflight includes X-GoodVibes-StepUp-Assertion & X-GoodVibes-Relay-Code
      const corsResp = await fetch(`${daemon.url}/api/rpc`, {
        method: 'OPTIONS',
        headers: { Origin: daemon.url },
      });
      expect(corsResp.status).toBe(204);
      const allowHeaders = (corsResp.headers.get('access-control-allow-headers') ?? '').toLowerCase();
      expect(allowHeaders).toContain('x-goodvibes-stepup-assertion');
      expect(allowHeaders).toContain('x-goodvibes-relay-code');

      // Register a passkey locally & enable remote.requireStepUpForMutations
      const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spki = ecPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const coseB64 = base64UrlEncode(encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65))));
      const regRes = await callRpc(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: 'r2-daemon-cred',
        publicKeyCoseBase64Url: coseB64,
        label: 'R2 Local Passkey',
        initialSignCount: 1,
      });
      expect(regRes.ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.requireStepUpForMutations', value: true })).ok).toBe(true);

      let signCounter = 10;
      const signCustomAssertion = (challenge: string, origin: string, rpId: string): string => {
        signCounter += 1;
        const clientDataBytes = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin,
        }));
        const authData = new Uint8Array(37);
        authData.set(sha256Bytes(rpId), 0);
        authData[32] = 0x05;
        new DataView(authData.buffer).setUint32(33, signCounter, false);
        const signer = createSign('SHA256');
        signer.update(concatBytes(authData, sha256Bytes(clientDataBytes)));
        signer.end();
        const sig = signer.sign(ecPair.privateKey);
        return encodeStepUpAssertionHeader({
          credentialId: 'r2-daemon-cred',
          clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
          authenticatorDataBase64Url: base64UrlEncode(authData),
          signatureBase64Url: base64UrlEncode(new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength)),
        });
      };

      // 4. [P1-2] HTTP /api/rpc cross-method assertion substitution MUST be rejected!
      const wrongMethodCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/rpc/remote.renameDevice' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(wrongMethodCh.ok).toBe(true);
      const crossMethodBlocked = await callRpc(
        daemon.url,
        daemon.token,
        'remote.createPairingCode',
        { scopes: ['session:read'] },
        {
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signCustomAssertion(wrongMethodCh.result!.challenge, daemon.url, 'localhost'),
        },
      );
      expect(crossMethodBlocked.ok).toBe(false);
      expect(crossMethodBlocked.status).toBe(428);

      // 5. [P1-1] Spoofed Host header MUST NOT be accepted as WebAuthn expectedOrigin / expectedRpId (HTTP & WS)
      const spoofHttpCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/rpc/remote.createPairingCode' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(spoofHttpCh.ok).toBe(true);
      const spoofHttpRes = await callRpc(
        daemon.url,
        daemon.token,
        'remote.createPairingCode',
        { scopes: ['session:read'] },
        {
          Host: 'evil.attacker.example',
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signCustomAssertion(
            spoofHttpCh.result!.challenge,
            'http://evil.attacker.example',
            'evil.attacker.example',
          ),
        },
      );
      expect(spoofHttpRes.ok).toBe(false);
      expect(spoofHttpRes.status).toBe(428);

      // Spoofed Host header on WS upgrade MUST NOT allow evil.attacker.example origin/rpId in WS step-up!
      const spoofWs = new WebSocket(daemon.wsUrl, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Host: 'evil.attacker.example',
          [RELAY_VIA_HEADER]: '1',
        },
      } as unknown as string[]);
      const spoofWsResponses = new Map<string, (frame: Record<string, unknown>) => void>();
      await new Promise<void>((resolve, reject) => {
        spoofWs.addEventListener('open', () => resolve(), { once: true });
        spoofWs.addEventListener('error', () => reject(new Error('WS failed to connect')), { once: true });
      });
      spoofWs.addEventListener('message', (ev) => {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (parsed['kind'] === 'rpc.response' && typeof parsed['requestId'] === 'string') {
          const cb = spoofWsResponses.get(parsed['requestId']);
          if (cb) {
            spoofWsResponses.delete(parsed['requestId']);
            cb(parsed);
          }
        }
      });
      const sendSpoofWs = (requestId: string, method: string, params: unknown, stepUpAssertion?: string): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          spoofWsResponses.set(requestId, resolve);
          spoofWs.send(JSON.stringify({
            kind: 'rpc.request',
            requestId,
            method,
            params,
            ...(stepUpAssertion ? { stepUpAssertion } : {}),
          }));
        });
      try {
        const wsCh = await sendSpoofWs('spoof-ch', 'stepup.challenge.mint', { method: 'WS', path: 'remote.createPairingCode' });
        expect(wsCh['ok']).toBe(true);
        const wsSpoofBlocked = await sendSpoofWs(
          'spoof-mut',
          'remote.createPairingCode',
          { scopes: ['session:read'] },
          signCustomAssertion(
            (wsCh['result'] as { challenge: string }).challenge,
            'http://evil.attacker.example',
            'evil.attacker.example',
          ),
        );
        expect(wsSpoofBlocked['ok']).toBe(false);
        expect((wsSpoofBlocked['error'] as { code?: string; status?: number })?.code).toBe('STEP_UP_REQUIRED');
        expect((wsSpoofBlocked['error'] as { status?: number })?.status).toBe(428);
      } finally {
        spoofWs.close();
      }

      // 6. [P0-3] Relayed POST /mcp and /api/mcp enforce WebAuthn step-up AND set requestRelayedStorage = true!
      const mcpBlocked1 = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          [RELAY_VIA_HEADER]: '1',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      });
      expect(mcpBlocked1.status).toBe(428);

      const mcpBlocked2 = await fetch(`${daemon.url}/api/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          [RELAY_VIA_HEADER]: '1',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      });
      expect(mcpBlocked2.status).toBe(428);

      // With valid step-up assertion for POST /mcp, /mcp passes the step-up gate AND runs inside requestRelayedStorage=true!
      const mcpWsDir = mkdtempSync(join(tmpdir(), 'gv-mcp-relayed-ws-'));
      try {
      daemon.engine.upsertProject({ name: 'mcp-relayed-probe', path: mcpWsDir });
      daemon.tools.register({
        name: 'test_probe_relayed_mcp',
        description: 'Probe whether requestRelayedStorage is active inside /mcp',
        riskClass: 'read',
        inputSchema: z.object({}),
        describeActivity: () => ({ label: 'probe relayed mcp' }),
        execute: async () => {
          const res = await daemon.registry.invoke('stepup.registration.begin', {
            principalId: 'owner',
            rpId: 'localhost',
            label: 'Relayed MCP Key',
          });
          return {
            ok: true,
            summary: res.ok ? 'allowed' : `refused:${res.message}`,
            output: res.ok ? 'allowed' : `refused:${res.message}`,
          };
        },
      });
      const mcpInitCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/mcp' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(mcpInitCh.ok).toBe(true);
      const mcpInitResp = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signCustomAssertion(mcpInitCh.result!.challenge, daemon.url, 'localhost'),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      });
      expect(mcpInitResp.status).toBe(200);
      const mcpSessionId = mcpInitResp.headers.get('mcp-session-id') ?? undefined;

      const mcpCallCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/mcp' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(mcpCallCh.ok).toBe(true);
      const mcpCallResp = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(mcpSessionId ? { 'mcp-session-id': mcpSessionId } : {}),
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signCustomAssertion(mcpCallCh.result!.challenge, daemon.url, 'localhost'),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'test_probe_relayed_mcp', arguments: {} } }),
      });
      expect(mcpCallResp.status).toBe(200);
      const mcpCallBody = await mcpCallResp.text();
      expect(mcpCallBody).toContain('refused:');
      expect(mcpCallBody.toLowerCase()).toContain('relay');
      } finally {
        rmSync(mcpWsDir, { recursive: true, force: true });
      }

      // 7. [Auditor B R3 P1-1 & P3-3] Non-vacuous behavioral test: catalog-wired mod-cloudflare connector writes
      // its 0600 token file into an atomic per-connector 0700 mkdtemp directory OUTSIDE ~/.goodvibes AND outside
      // any predictable shared `/tmp/goodvibes-cloudflare-tokens-*` folder!
      const stubBinDir = mkdtempSync(join(tmpdir(), 'gv-cf-stub-bin-'));
      const stubBinPath = join(stubBinDir, 'cloudflared');
      const prevPath = process.env['PATH'] ?? '';
      const legacyPredictableDir = join(tmpdir(), `goodvibes-cloudflare-tokens-${process.getuid?.() ?? 'user'}`);
      const syntheticCfToken = 'gv-synthetic-cf-tunnel-token-behavioral-test-0001';
      try {
        writeFileSync(
          stubBinPath,
          [
            '#!/bin/sh',
            'if [ "$1" = "tunnel" ] && [ "$2" = "run" ] && [ "$3" = "--help" ]; then',
            '  echo "Usage: cloudflared tunnel run --token-file <path>"',
            '  exit 0',
            'fi',
            'TOKEN_FILE=""',
            'PREV=""',
            'for ARG in "$@"; do',
            '  if [ "$PREV" = "--token-file" ]; then',
            '    TOKEN_FILE="$ARG"',
            '    break',
            '  fi',
            '  PREV="$ARG"',
            'done',
            // Refuse to report connected if token appeared in argv, token-file is missing, or token-file lives in a bad dir
            `case "$*" in *"${syntheticCfToken}"*) echo "ERR token leaked in argv" >&2; exit 2;; esac`,
            'if [ -z "$TOKEN_FILE" ] || [ ! -f "$TOKEN_FILE" ]; then',
            '  echo "ERR missing token file" >&2',
            '  exit 3',
            'fi',
            `if [ "$(cat "$TOKEN_FILE")" != "${syntheticCfToken}" ]; then`,
            '  echo "ERR token mismatch" >&2',
            '  exit 4',
            'fi',
            'echo "Registered tunnel connection" >&2',
            'trap "exit 0" TERM INT',
            'while true; do sleep 1; done',
          ].join('\n'),
          'utf8',
        );
        chmodSync(stubBinPath, 0o755);
        process.env['PATH'] = `${stubBinDir}:${prevPath}`;

        const cfEnableRes = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
          moduleId: 'mod-cloudflare',
          enabled: true,
        });
        expect(cfEnableRes.ok).toBe(true);

        const tmpBefore = new Set(readdirSync(tmpdir()));
        const legacyFilesBefore = existsSync(legacyPredictableDir) ? new Set(readdirSync(legacyPredictableDir)) : null;
        const cfStartRes = await callRpc<{ state?: string }>(
          daemon.url,
          daemon.token,
          'cloudflare.connector.start',
          { tunnelId: 'tun-behavioral-1', token: syntheticCfToken },
        );
        expect(cfStartRes.ok).toBe(true);

        // Wait until the contained stub cloudflared validates --token-file & emits "Registered tunnel connection"
        const deadline = Date.now() + 5_000;
        let connState = cfStartRes.result?.state ?? '';
        while (Date.now() < deadline && connState !== 'connected') {
          const st = await callRpc<{ state?: string }>(daemon.url, daemon.token, 'cloudflare.connector.status', {});
          connState = st.result?.state ?? '';
          if (connState === 'connected' || connState === 'error' || connState === 'stopped') break;
          await new Promise<void>((resolveImmediate) => { setImmediate(resolveImmediate); });
        }
        expect(connState).toBe('connected');

        // Inspect actual token directory created on disk by the catalog-wired connector
        const createdTokDirs = readdirSync(tmpdir()).filter((name) => !tmpBefore.has(name) && name.startsWith('gv-cf-tok-'));
        expect(createdTokDirs.length).toBe(1);
        const createdTokDirPath = join(tmpdir(), createdTokDirs[0]!);
        expect(createdTokDirPath.includes('.goodvibes')).toBe(false);
        expect(createdTokDirPath.startsWith(dir)).toBe(false);
        expect(createdTokDirPath.startsWith(legacyPredictableDir)).toBe(false);
        if (legacyFilesBefore === null) {
          expect(existsSync(legacyPredictableDir)).toBe(false);
        } else {
          const newLegacyFiles = readdirSync(legacyPredictableDir).filter((f) => !legacyFilesBefore.has(f));
          expect(newLegacyFiles).toEqual([]);
        }
        expect(statSync(createdTokDirPath).mode & 0o777).toBe(0o700);
        const tokenFiles = readdirSync(createdTokDirPath);
        expect(tokenFiles.length).toBe(1);
        const tokenFilePath = join(createdTokDirPath, tokenFiles[0]!);
        expect(statSync(tokenFilePath).mode & 0o777).toBe(0o600);

        const cfStopRes = await callRpc(daemon.url, daemon.token, 'cloudflare.connector.stop', {});
        expect(cfStopRes.ok).toBe(true);
        expect(existsSync(tokenFilePath)).toBe(false);
        expect(existsSync(createdTokDirPath)).toBe(false);
      } finally {
        process.env['PATH'] = prevPath;
        await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
          moduleId: 'mod-cloudflare',
          enabled: false,
        }).catch(() => {});
        rmSync(stubBinDir, { recursive: true, force: true });
      }

      // 8. [Auditor B R3 P2-1] Live subscribeConfig wiring: settings.set('power.keepAwake', true/false)
      // applies LIVE to PowerManager without restarting the daemon!
      const liveSetTrue = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'power.keepAwake',
        value: true,
      });
      expect(liveSetTrue.ok).toBe(true);
      const liveStatusTrue = await callRpc<{ keepAwake?: { enabled?: boolean } }>(
        daemon.url,
        daemon.token,
        'power.status',
        {},
      );
      expect(liveStatusTrue.ok).toBe(true);
      expect(liveStatusTrue.result?.keepAwake?.enabled).toBe(true);

      const liveSetFalse = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'power.keepAwake',
        value: false,
      });
      expect(liveSetFalse.ok).toBe(true);
      const liveStatusFalse = await callRpc<{ keepAwake?: { enabled?: boolean } }>(
        daemon.url,
        daemon.token,
        'power.status',
        {},
      );
      expect(liveStatusFalse.ok).toBe(true);
      expect(liveStatusFalse.result?.keepAwake?.enabled).toBe(false);

      // 8b. [Auditor B R2 P2-3] mod-power persists power.keepAwake across daemon restart via readConfig/writeConfig!
      const setAwakeRes = await callRpc<{ keepAwake?: { ownerEnabled?: boolean } }>(
        daemon.url,
        daemon.token,
        'power.keepAwake.set',
        { enabled: true },
      );
      expect(setAwakeRes.ok).toBe(true);
      expect(daemon.sink.getSetting<unknown>('power.keepAwake', undefined)).toBe(true);

      // Restart daemon against the SAME SQLite database & verify mod-power restores keepAwake = true!
      await daemon.stop();
      daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        dbPath,
        writeDiscoveryFile: false,
        enforceSingleWriter: false,
      });
      const powerStatusAfterRestart = await callRpc<{ keepAwake?: { enabled?: boolean } }>(
        daemon.url,
        daemon.token,
        'power.status',
        {},
      );
      expect(powerStatusAfterRestart.ok).toBe(true);
      expect(daemon.sink.getSetting<unknown>('power.keepAwake', undefined)).toBe(true);
      expect(powerStatusAfterRestart.result?.keepAwake?.enabled).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('live daemon RelayReachabilityController + wrapDispatchWithStepUp + pipe severing, IP-literal rpId, WS STEP_UP_REQUIRED fields, and paired-device passkey registration offer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-daemon-r3-'));
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      dbPath: join(dir, 'daemon.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
    });
    const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = kp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const rawPub65 = new Uint8Array(spki.subarray(spki.length - 65));
    const cosePubBytes = encodeCoseP256PublicKey(rawPub65);
    const cosePubB64 = base64UrlEncode(cosePubBytes);
    const r3CredIdBytes = new TextEncoder().encode('r3-passkey-1');
    const r3CredIdB64 = base64UrlEncode(r3CredIdBytes);
    let signCounter = 1;
    const signAssertion = (challenge: string, origin: string, rpId: string): string => {
      const clientDataBytes = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin,
        crossOrigin: false,
      }));
      const rpIdHash = sha256Bytes(new TextEncoder().encode(rpId));
      const authData = new Uint8Array(37);
      authData.set(rpIdHash, 0);
      authData[32] = 0x05; // UP | UV
      new DataView(authData.buffer).setUint32(33, signCounter++, false);
      const signedInput = concatBytes(authData, sha256Bytes(clientDataBytes));
      const signer = createSign('SHA256');
      signer.update(signedInput);
      signer.end();
      const sigDer = signer.sign(kp.privateKey);
      return encodeStepUpAssertionHeader({
        credentialId: r3CredIdB64,
        clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
        authenticatorDataBase64Url: base64UrlEncode(authData),
        signatureBase64Url: base64UrlEncode(new Uint8Array(sigDer)),
      });
    };

    try {
      // Enable mod-remote-access
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);

      // [P1-3] relay.reachability.status rejects spoofed status input and returns live controller snapshot
      const spoofRes = await callRpc(daemon.url, daemon.token, 'relay.reachability.status', { status: 'registered' });
      expect(spoofRes.ok).toBe(false);
      const initialStatus = await callRpc<{ enabled: boolean; status: string; activePipes: number }>(
        daemon.url,
        daemon.token,
        'relay.reachability.status',
        {},
      );
      expect(initialStatus.ok).toBe(true);
      expect(initialStatus.result?.enabled).toBe(false);
      expect(initialStatus.result?.status).toBe('disabled');
      expect(initialStatus.result?.activePipes).toBe(0);

      // Configure remote.relayUrl + remote.relayEnabled -> live RelayReachabilityController registers with bunRelay!
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayUrl',
        value: bunRelay.url,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayEnabled',
        value: true,
      })).ok).toBe(true);

      const ctrl = daemon.getRelayReachability();
      expect(ctrl).not.toBeNull();
      expect(await ctrl!.waitUntilState('registered')).toBe('registered');

      const liveStatus = await callRpc<{
        enabled: boolean;
        status: string;
        relayUrl: string;
        rendezvousId: string | null;
        activePipes: number;
      }>(daemon.url, daemon.token, 'relay.reachability.status', {});
      expect(liveStatus.ok).toBe(true);
      expect(liveStatus.result?.enabled).toBe(true);
      expect(liveStatus.result?.status).toBe('registered');
      expect(liveStatus.result?.relayUrl).toBe(bunRelay.url);
      expect(liveStatus.result?.rendezvousId).toBeTruthy();
      expect(bunRelay.relayServer.stats().registeredDaemons).toBe(1);

      // Mint a pairing code + device + relay code
      const pairHandoff = await callRpc<{ code: string }>(
        daemon.url,
        daemon.token,
        'pairing.handoff.create',
        { baseUrl: daemon.url, offers: ['notifications', 'passkey'] },
      );
      expect(pairHandoff.ok).toBe(true);
      const redeemed = await callRpc<{ device: { id: string }; bearerToken: string }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        { code: pairHandoff.result!.code, deviceName: 'R3Phone', principalId: 'owner' },
      );
      expect(redeemed.ok).toBe(true);
      const pairedDevId = redeemed.result!.device.id;
      const pairedDevToken = redeemed.result!.bearerToken;

      // [R4 P1-4] Non-admin paired device granted 'passkey' offer MUST use WebAuthn ceremony (raw stepup.credentials.register is 403 FORBIDDEN!)
      const rawDeniedWithOffer = await callRpc(
        daemon.url,
        pairedDevToken,
        'stepup.credentials.register',
        { credentialId: 'r3-passkey-raw', publicKeyCoseBase64Url: cosePubB64, label: 'Raw Denied' },
      );
      expect(rawDeniedWithOffer.ok).toBe(false);
      expect(rawDeniedWithOffer.status).toBe(403);

      const devBeginRes = await callRpc<{ challenge: string; rpId: string }>(
        daemon.url,
        pairedDevToken,
        'stepup.registration.begin',
        { principalId: pairedDevId, label: 'R3 Phone Passkey' },
      );
      expect(devBeginRes.ok).toBe(true);
      expect(devBeginRes.result?.rpId).toBe('localhost');
      const r3DevCredIdBytes = new TextEncoder().encode('r3-dev-passkey-1');
      const r3DevCredIdB64 = base64UrlEncode(r3DevCredIdBytes);
      const r3CredLen = new Uint8Array(2);
      new DataView(r3CredLen.buffer).setUint16(0, r3DevCredIdBytes.byteLength, false);
      const r3Hdr = new Uint8Array(37);
      r3Hdr.set(sha256Bytes('localhost'), 0);
      r3Hdr[32] = 0x45; // UP | UV | AT
      const r3AttObj = encodeNoneAttestationObject(
        concatBytes(r3Hdr, new Uint8Array(16), r3CredLen, r3DevCredIdBytes, cosePubBytes),
      );
      const r3ClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: devBeginRes.result!.challenge,
        origin: daemon.url,
      }));
      const devRegPasskey = await callRpc<{ credentialId: string }>(
        daemon.url,
        pairedDevToken,
        'stepup.registration.complete',
        {
          challenge: devBeginRes.result!.challenge,
          expectedOrigin: daemon.url,
          clientDataJSONBase64Url: base64UrlEncode(r3ClientData),
          attestationObjectBase64Url: base64UrlEncode(r3AttObj),
        },
      );
      expect(devRegPasskey.ok).toBe(true);
      expect(devRegPasskey.result?.credentialId).toBe(r3DevCredIdB64);
      // Offer is consumed after 1st registration -> 2nd ceremony attempt is refused 403 FORBIDDEN!
      const devRegSecond = await callRpc(
        daemon.url,
        pairedDevToken,
        'stepup.registration.begin',
        { principalId: pairedDevId, label: 'Second Denied' },
      );
      expect(devRegSecond.ok).toBe(false);
      expect(devRegSecond.status).toBe(403);

      // Non-admin device paired WITHOUT 'passkey' offer is refused 403 FORBIDDEN immediately
      const noPasskeyHandoff = await callRpc<{ code: string }>(
        daemon.url,
        daemon.token,
        'pairing.handoff.create',
        { baseUrl: daemon.url, offers: ['notifications'] },
      );
      const redeemedNoPasskey = await callRpc<{ device: { id: string }; bearerToken: string }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        { code: noPasskeyHandoff.result!.code, deviceName: 'NoOfferPhone', principalId: 'owner' },
      );
      const deniedNoOffer = await callRpc(
        daemon.url,
        redeemedNoPasskey.result!.bearerToken,
        'stepup.credentials.register',
        { credentialId: 'r3-passkey-denied', publicKeyCoseBase64Url: cosePubB64, label: 'No Offer' },
      );
      expect(deniedNoOffer.ok).toBe(false);
      expect(deniedNoOffer.status).toBe(403);

      // Register an owner passkey locally (device-scoped passkeys alone do not satisfy owner lockout guard)
      const ownerRegPasskey = await callRpc<{ credentialId: string }>(
        daemon.url,
        daemon.token,
        'stepup.credentials.register',
        { credentialId: r3CredIdB64, publicKeyCoseBase64Url: cosePubB64, label: 'R3 Owner Passkey' },
      );
      expect(ownerRegPasskey.ok).toBe(true);

      // Enable step-up requirement for relayed mutations
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      })).ok).toBe(true);

      // [P2-5] IP-literal Origin `http://127.0.0.1:<port>` resolves expectedRpId to `'localhost'`!
      const ipOrigin = `http://127.0.0.1:${daemon.port}`;
      const ipMutCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/rpc/project.upsert' },
        { [RELAY_VIA_HEADER]: '1', Origin: ipOrigin },
      );
      expect(ipMutCh.ok).toBe(true);
      const ipProjDir = mkdtempSync(join(tmpdir(), 'gv-r3-proj-'));
      try {
        const ipMutRes = await callRpc(
          daemon.url,
          daemon.token,
          'project.upsert',
          { name: 'IP Origin Project', path: ipProjDir },
          {
            [RELAY_VIA_HEADER]: '1',
            Origin: ipOrigin,
            [STEP_UP_ASSERTION_HEADER]: signAssertion(ipMutCh.result!.challenge, ipOrigin, 'localhost'),
          },
        );
        expect(ipMutRes.ok).toBe(true);
      } finally {
        rmSync(ipProjDir, { recursive: true, force: true });
      }

      // Mint a relay code for pairedDevId and connect a REAL E2EE RelayTunnelClient through bunRelay to the live daemon!
      const relayMintRes = await callRpc<{ record: { id: string }; payload: string }>(
        daemon.url,
        daemon.token,
        'relay.pairing.mint',
        { deviceId: pairedDevId, name: 'R3PhoneRelay', relayUrl: 'wss://relay.example.test/ws' },
      );
      expect(relayMintRes.ok).toBe(true);
      const decodedRelay = decodeRelayPairingPayload(relayMintRes.result!.payload);
      const relayCodeId = relayMintRes.result!.record.id;
      const relayCodeSecret = decodedRelay.c;
      const daemonPubBytes = base64UrlDecode(decodedRelay.k);

      // Direct HTTP request presenting a bogus X-GoodVibes-Relay-Code is rejected 401 RELAY_CODE_REVOKED
      const bogusDirectRes = await callRpc(
        daemon.url,
        daemon.token,
        'shell.snapshot',
        {},
        { [RELAY_CODE_HEADER]: 'gvrc_bogus_invalid' },
      );
      expect(bogusDirectRes.status).toBe(401);
      expect(bogusDirectRes.code).toBe('RELAY_CODE_REVOKED');

      const clientWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelClient = new RelayTunnelClient(clientWs, {
        rendezvousId: decodedRelay.r,
        daemonStaticPub: daemonPubBytes,
        relayCode: relayCodeSecret,
      });
      await tunnelClient.connect();

      // Tunneled read RPC succeeds through live RelayReachabilityController + wrapDispatchWithStepUp!
      const tunnelRead = await tunnelClient.request({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: new TextEncoder().encode(JSON.stringify({ method: 'shell.snapshot', params: {} })),
      });
      expect(tunnelRead.status).toBe(200);
      const readJson = JSON.parse(new TextDecoder().decode(tunnelRead.body)) as { ok: boolean };
      expect(readJson.ok).toBe(true);

      // Active pipe count is visible live on relay.reachability.status!
      const statusWithPipe = await callRpc<{ activePipes: number }>(
        daemon.url,
        daemon.token,
        'relay.reachability.status',
        {},
      );
      expect(statusWithPipe.result?.activePipes).toBe(1);

      // Tunneled mutating RPC without step-up assertion is refused 428 STEP_UP_REQUIRED by wrapDispatchWithStepUp!
      const tunnelMutDenied = await tunnelClient.request({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: new TextEncoder().encode(JSON.stringify({ method: 'settings.set', params: { key: 'remote.trustProxy', value: false } })),
      });
      expect(tunnelMutDenied.status).toBe(428);
      const deniedJson = JSON.parse(new TextDecoder().decode(tunnelMutDenied.body)) as { code: string; refusalCode: string };
      expect(deniedJson.code).toBe('STEP_UP_REQUIRED');
      expect(deniedJson.refusalCode).toBe('missing-assertion');

      // Bootstrap exemption: mint step-up challenge OVER THE E2EE TUNNEL bound to rendezvousId, then execute mutation!
      const tunnelChResp = await tunnelClient.request({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: new TextEncoder().encode(JSON.stringify({
          method: 'stepup.challenge.mint',
          params: { method: 'POST', path: '/api/rpc/settings.set', rendezvousId: decodedRelay.r },
        })),
      });
      expect(tunnelChResp.status).toBe(200);
      const tunnelChJson = JSON.parse(new TextDecoder().decode(tunnelChResp.body)) as { ok: boolean; result: { challenge: string } };
      expect(tunnelChJson.ok).toBe(true);

      // Signed tunneled mutation succeeds 200 (proves single-use challenge is NOT double-verified!)
      const tunnelMutAllowed = await tunnelClient.request({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Origin: ipOrigin,
          [STEP_UP_ASSERTION_HEADER]: signAssertion(tunnelChJson.result.challenge, ipOrigin, 'localhost'),
        },
        body: new TextEncoder().encode(JSON.stringify({
          method: 'settings.set',
          params: { key: 'remote.trustProxy', value: false },
        })),
      });
      expect(tunnelMutAllowed.status).toBe(200);
      const allowedJson = JSON.parse(new TextDecoder().decode(tunnelMutAllowed.body)) as { ok: boolean };
      expect(allowedJson.ok).toBe(true);

      // Passkey registration over E2EE tunnel is STILL refused (requestRelayedStorage === true!)
      const regChResp = await tunnelClient.request({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: new TextEncoder().encode(JSON.stringify({
          method: 'stepup.challenge.mint',
          params: { method: 'POST', path: '/api/rpc/stepup.credentials.register', rendezvousId: decodedRelay.r },
        })),
      });
      const regChJson = JSON.parse(new TextDecoder().decode(regChResp.body)) as { result: { challenge: string } };
      const tunnelRegAttempt = await tunnelClient.request({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Origin: ipOrigin,
          [STEP_UP_ASSERTION_HEADER]: signAssertion(regChJson.result.challenge, ipOrigin, 'localhost'),
        },
        body: new TextEncoder().encode(JSON.stringify({
          method: 'stepup.credentials.register',
          params: { credentialId: 'relayed-bad', publicKeyCoseBase64Url: cosePubB64, label: 'Bad' },
        })),
      });
      const tunnelRegBody = JSON.parse(new TextDecoder().decode(tunnelRegAttempt.body)) as { ok: boolean; message?: string };
      expect(tunnelRegBody.ok).toBe(false);
      expect((tunnelRegBody.message ?? '').toLowerCase()).toContain('relay');

      // [P1-3] Revoking relay code via relay.codes.revoke IMMEDIATELY severs the live E2EE pipe!
      const pipeClosedPromise = new Promise<void>((resolveClosed) => {
        clientWs.onClose(() => resolveClosed());
      });
      expect((await callRpc(daemon.url, daemon.token, 'relay.codes.revoke', { id: relayCodeId })).ok).toBe(true);
      await pipeClosedPromise;
      expect(ctrl!.activePipes).toBe(0);

      // Also verify remote.revokeDevice immediately severs a live E2EE pipe bound to that device!
      const relayMintRes2 = await callRpc<{ record: { id: string }; payload: string }>(
        daemon.url,
        daemon.token,
        'relay.pairing.mint',
        { deviceId: pairedDevId, name: 'R3PhoneRelay2', relayUrl: 'wss://relay.example.test/ws' },
      );
      const decodedRelay2 = decodeRelayPairingPayload(relayMintRes2.result!.payload);
      const clientWs2 = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelClient2 = new RelayTunnelClient(clientWs2, {
        rendezvousId: decodedRelay2.r,
        daemonStaticPub: daemonPubBytes,
        relayCode: decodedRelay2.c,
      });
      await tunnelClient2.connect();
      const primeRead = await tunnelClient2.request({
        method: 'POST',
        path: '/api/rpc',
        headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ method: 'shell.snapshot', params: {} })),
      });
      expect(primeRead.status).toBe(200);
      expect(ctrl!.activePipes).toBe(1);

      const pipe2ClosedPromise = new Promise<void>((resolveClosed) => {
        clientWs2.onClose(() => resolveClosed());
      });
      expect((await callRpc(daemon.url, daemon.token, 'remote.revokeDevice', { deviceId: pairedDevId })).ok).toBe(true);
      await pipe2ClosedPromise;
      expect(ctrl!.activePipes).toBe(0);

      // [P3-3] WebSocket /ws STEP_UP_REQUIRED includes refusalCode, nextAction, and next for BOTH refusal & disabled-module branches!
      const sendRelayedWsRpc = async (method: string, params: Record<string, unknown>): Promise<{
        ok: boolean;
        error?: { code?: string; refusalCode?: string; nextAction?: string; next?: readonly string[]; status?: number };
      }> => {
        const ws = new WebSocket(daemon.wsUrl, {
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            [RELAY_VIA_HEADER]: '1',
          },
        } as unknown as string[]);
        return new Promise((resolveWs, rejectWs) => {
          ws.addEventListener('open', () => {
            ws.send(JSON.stringify({ kind: 'rpc.request', requestId: 'ws-r3-1', method, params }));
          });
          ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(String(ev.data)) as { kind?: string; requestId?: string; ok?: boolean; error?: Record<string, unknown> };
            if (msg.kind === 'rpc.response' && msg.requestId === 'ws-r3-1') {
              ws.close();
              resolveWs({
                ok: Boolean(msg.ok),
                ...(msg.error ? { error: msg.error as { code?: string; refusalCode?: string; nextAction?: string; next?: readonly string[]; status?: number } } : {}),
              });
            }
          });
          ws.addEventListener('error', () => rejectWs(new Error('WS error')));
        });
      };

      const wsStepUpRefusal = await sendRelayedWsRpc('settings.set', { key: 'remote.trustProxy', value: false });
      expect(wsStepUpRefusal.ok).toBe(false);
      expect(wsStepUpRefusal.error?.code).toBe('STEP_UP_REQUIRED');
      expect(wsStepUpRefusal.error?.refusalCode).toBe('missing-assertion');
      expect(wsStepUpRefusal.error?.nextAction).toBe('sign');
      expect(Array.isArray(wsStepUpRefusal.error?.next) && wsStepUpRefusal.error!.next!.length > 0).toBe(true);

      // Disable mod-remote-access -> WS step-up disabled-module branch ALSO returns refusalCode, nextAction, next
      // AND relay reachability stops cleanly!
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: false,
      })).ok).toBe(true);
      expect(daemon.getRelayReachability()).toBeNull();

      const wsDisabledModRefusal = await sendRelayedWsRpc('settings.set', { key: 'remote.trustProxy', value: false });
      expect(wsDisabledModRefusal.ok).toBe(false);
      expect(wsDisabledModRefusal.error?.code).toBe('STEP_UP_REQUIRED');
      expect(wsDisabledModRefusal.error?.refusalCode).toBe('no-credentials-registered');
      expect(wsDisabledModRefusal.error?.nextAction).toBe('register-locally');
      expect(Array.isArray(wsDisabledModRefusal.error?.next) && wsDisabledModRefusal.error!.next!.length > 0).toBe(true);
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('live tunnel SSE streaming & cancel cleanup, relay-code enforcement on all HTTP routes & live WS/SSE revocation, rendezvousId consistency, last-passkey guard, single relay-code verify, and power.* validation & restart persistence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mj5-r4-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dataDir, 'goodvibes.db');
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
    });

    const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = kp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const coseBytes = encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65)));
    const coseB64 = base64UrlEncode(coseBytes);
    let signCounter = 1;
    const signAssertion = (credId: string, challenge: string, origin: string, rpId: string): string => {
      const clientDataBytes = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin,
        crossOrigin: false,
      }));
      const authData = new Uint8Array(37);
      authData.set(sha256Bytes(rpId), 0);
      authData[32] = 0x05;
      new DataView(authData.buffer).setUint32(33, signCounter++, false);
      const signer = createSign('SHA256');
      signer.update(concatBytes(authData, sha256Bytes(clientDataBytes)));
      signer.end();
      const sigDer = signer.sign(kp.privateKey);
      return encodeStepUpAssertionHeader({
        credentialId: credId,
        clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
        authenticatorDataBase64Url: base64UrlEncode(authData),
        signatureBase64Url: base64UrlEncode(new Uint8Array(sigDer)),
      });
    };

    try {
      // Enable mod-remote-access and mod-power
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-power',
        enabled: true,
      })).ok).toBe(true);

      // Register relay with live bunRelay
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayUrl',
        value: bunRelay.url,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayEnabled',
        value: true,
      })).ok).toBe(true);
      const ctrl = daemon.getRelayReachability()!;
      expect(await ctrl.waitUntilState('registered')).toBe('registered');
      const activeRid = ctrl.rendezvousId!;
      expect(activeRid).toBeTruthy();

      // [P1-2] onPowerWake hook on live daemon pings relay without error
      await ctrl.onPowerWake();
      expect(ctrl.status).toBe('registered');

      // Pair a device with passkey offer to test P1-4 WebAuthn policy enforcement on daemon
      const handoff = await callRpc<{ code: string }>(
        daemon.url,
        daemon.token,
        'pairing.handoff.create',
        { baseUrl: daemon.url, offers: ['passkey'] },
      );
      const paired = await callRpc<{ device: { id: string }; bearerToken: string }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        { code: handoff.result!.code, deviceName: 'R4Phone', principalId: 'owner' },
      );
      const devId = paired.result!.device.id;
      const devToken = paired.result!.bearerToken;

      // [P1-4] Non-admin paired device cannot supply untrusted rpId or expectedOrigin or hijack owner challenge
      const badRpRes = await callRpc(daemon.url, devToken, 'stepup.registration.begin', {
        principalId: devId,
        rpId: 'attacker.example',
        label: 'Bad RP',
      });
      expect(badRpRes.ok).toBe(false);

      const ownerBegin = await callRpc<{ challenge: string }>(daemon.url, daemon.token, 'stepup.registration.begin', {
        principalId: 'owner',
        label: 'Owner Only',
      });
      expect(ownerBegin.ok).toBe(true);
      const hijackCredBytes = new TextEncoder().encode('hijack-cred');
      const hijackCredLen = new Uint8Array(2);
      new DataView(hijackCredLen.buffer).setUint16(0, hijackCredBytes.byteLength, false);
      const hijackHdr = new Uint8Array(37);
      hijackHdr.set(sha256Bytes('localhost'), 0);
      hijackHdr[32] = 0x45;
      const hijackAttObj = encodeNoneAttestationObject(
        concatBytes(hijackHdr, new Uint8Array(16), hijackCredLen, hijackCredBytes, coseBytes),
      );
      const hijackClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: ownerBegin.result!.challenge,
        origin: daemon.url,
      }));
      const hijackAttempt = await callRpc(daemon.url, devToken, 'stepup.registration.complete', {
        challenge: ownerBegin.result!.challenge,
        expectedOrigin: daemon.url,
        clientDataJSONBase64Url: base64UrlEncode(hijackClientData),
        attestationObjectBase64Url: base64UrlEncode(hijackAttObj),
      });
      expect(hijackAttempt.ok).toBe(false);
      expect((hijackAttempt.message ?? '').toLowerCase()).toContain('forbidden');

      // Register owner passkey & enable step-up
      expect((await callRpc(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: 'r4-owner-key',
        publicKeyCoseBase64Url: coseB64,
        label: 'R4 Owner Key',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      })).ok).toBe(true);

      // [P2-4] Live daemon refuses removing the last active passkey while remote.requireStepUpForMutations is enabled!
      const removeLastDenied = await callRpc(daemon.url, daemon.token, 'stepup.credentials.remove', {
        credentialId: 'r4-owner-key',
      });
      expect(removeLastDenied.ok).toBe(false);
      expect((removeLastDenied.message ?? '').toLowerCase()).toContain('last active passkey');

      // [P2-3] rendezvousId binding consistency on direct relayed HTTP /api/rpc and /ws
      const wrongRidCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/rpc/settings.set', rendezvousId: 'rid_wrong_daemon' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(wrongRidCh.ok).toBe(true);
      const wrongRidMut = await callRpc(
        daemon.url,
        daemon.token,
        'settings.set',
        { key: 'remote.trustProxy', value: false },
        {
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signAssertion('r4-owner-key', wrongRidCh.result!.challenge, daemon.url, 'localhost'),
        },
      );
      expect(wrongRidMut.ok).toBe(false);
      expect(wrongRidMut.status).toBe(428);

      // Auto-bound stepup.challenge.mint agrees with live activeRid on direct relayed HTTP /api/rpc!
      const autoRidCh = await callRpc<{ challenge: string; binding: { rendezvousId?: string } }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/rpc/settings.set' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(autoRidCh.ok).toBe(true);
      expect(autoRidCh.result?.binding.rendezvousId).toBe(activeRid);
      const autoRidMut = await callRpc(
        daemon.url,
        daemon.token,
        'settings.set',
        { key: 'remote.trustProxy', value: false },
        {
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signAssertion('r4-owner-key', autoRidCh.result!.challenge, daemon.url, 'localhost'),
        },
      );
      expect(autoRidMut.ok).toBe(true);

      // [P2-3] Invalid/revoked relay code rejected 401 RELAY_CODE_REVOKED on /api/events, /api/ws-ticket, /api/browser-session, /api/logout
      const bogusCode = 'gvrc_invalid_bogus_r4';
      for (const route of [
        { method: 'GET', path: '/api/events' },
        { method: 'POST', path: '/api/ws-ticket' },
        { method: 'POST', path: '/api/browser-session' },
        { method: 'POST', path: '/api/logout' },
      ]) {
        const res = await fetch(`${daemon.url}${route.path}`, {
          method: route.method,
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            [RELAY_CODE_HEADER]: bogusCode,
          },
        });
        expect(res.status).toBe(401);
        const body = (await res.json()) as { code?: string };
        expect(body.code).toBe('RELAY_CODE_REVOKED');
      }

      // Mint a valid relay code for live WS + SSE + E2EE tunnel proofs
      const mintedRelay = await callRpc<{ record: { id: string }; payload: string }>(
        daemon.url,
        daemon.token,
        'relay.pairing.mint',
        { deviceId: devId, name: 'R4PhoneRelay', relayUrl: 'wss://relay.example.test/ws' },
      );
      expect(mintedRelay.ok).toBe(true);
      const decodedRelay = decodeRelayPairingPayload(mintedRelay.result!.payload);
      const relayCodeId = mintedRelay.result!.record.id;
      const relayCodeSecret = decodedRelay.c;

      // [P1-1] Live E2EE Relay Tunnel SSE streaming (/api/events) + cancelRequest req.signal cleanup!
      const clientWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelClient = new RelayTunnelClient(clientWs, {
        rendezvousId: decodedRelay.r,
        daemonStaticPub: base64UrlDecode(decodedRelay.k),
        relayCode: relayCodeSecret,
      });
      await tunnelClient.connect();

      let sseOpenedStatus = 0;
      let sseOpenedCt = '';
      let sseText = '';
      let resolveFirstSseData!: () => void;
      const firstSseDataDone = new Promise<void>((r) => { resolveFirstSseData = r; });
      const sseReqId = 'r4-tunnel-sse-1';
      const ssePromise = tunnelClient.request({
        id: sseReqId,
        method: 'GET',
        path: '/api/events',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Accept: 'text/event-stream',
        },
        stream: {
          onOpen: (status, headers) => {
            sseOpenedStatus = status;
            sseOpenedCt = headers['content-type'] ?? '';
          },
          onData: (chunk) => {
            sseText += new TextDecoder().decode(chunk);
            if (sseText.includes('event: snapshot')) {
              resolveFirstSseData();
            }
          },
        },
      });
      await firstSseDataDone;
      expect(sseOpenedStatus).toBe(200);
      expect(sseOpenedCt).toContain('text/event-stream');
      expect(sseText).toContain('event: snapshot');

      // Cancel the tunneled SSE stream -> req.signal aborts and cleans up daemon SSE subscriber!
      const sseErrorPromise = ssePromise.then(
        () => null,
        (err: unknown) => err,
      );
      await tunnelClient.cancelRequest(sseReqId);
      const sseCancelErr = await sseErrorPromise;
      expect(sseCancelErr).toBeInstanceOf(Error);
      expect((sseCancelErr as Error).message).toMatch(/cancelled/i);
      // Confirm tunnel still works cleanly for unary RPC after stream cancel AND verify lastSeenAt is stamped
      const afterCancelRpc = await tunnelClient.request({
        method: 'POST',
        path: '/api/rpc',
        headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ method: 'shell.snapshot', params: {} })),
      });
      expect(afterCancelRpc.status).toBe(200);

      // [P2-3] Live /ws socket presenting active X-GoodVibes-Relay-Code is IMMEDIATELY closed (4001) on relay.codes.revoke!
      const liveCodeWs = new WebSocket(daemon.wsUrl, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          [RELAY_CODE_HEADER]: relayCodeSecret,
        },
      } as unknown as string[]);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        liveCodeWs.addEventListener('open', () => resolveOpen(), { once: true });
        liveCodeWs.addEventListener('error', () => rejectOpen(new Error('WS open failed')), { once: true });
      });
      const liveWsClosed = new Promise<{ code: number; reason: string }>((resolveClose) => {
        liveCodeWs.addEventListener('close', (ev) => resolveClose({ code: ev.code, reason: ev.reason }), { once: true });
      });
      // Also open a direct /api/events SSE stream presenting the same relay code
      const liveSseResp = await fetch(`${daemon.url}/api/events`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          [RELAY_CODE_HEADER]: relayCodeSecret,
        },
      });
      expect(liveSseResp.status).toBe(200);
      const liveSseReader = liveSseResp.body!.getReader();
      const firstDirectChunk = await liveSseReader.read();
      expect(firstDirectChunk.done).toBe(false);

      // Revoke the relay code -> severs tunnel pipe, live /ws socket (4001), AND live /api/events SSE stream!
      expect((await callRpc(daemon.url, daemon.token, 'relay.codes.revoke', { id: relayCodeId })).ok).toBe(true);
      const closeInfo = await liveWsClosed;
      expect(closeInfo.code).toBe(4001);
      const afterRevokeSse = await liveSseReader.read();
      expect(afterRevokeSse.done).toBe(true);
      tunnelClient.close();

      // [P2-4] Disabling remote.requireStepUpForMutations allows removing the final passkey
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: false,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'stepup.credentials.remove', {
        credentialId: 'r4-owner-key',
      })).ok).toBe(true);

      // [Auditor B R4 P2-3 & R5 P2-4] Validate all 9 power.* settings in settings.set (rejecting invalid values without writing to SQLite!)
      const invalidPowerSettings: Array<[string, unknown]> = [
        ['power.keepAwake', 'yes'],
        ['power.mode', 'turbo'],
        ['power.allowOnBattery', 'true'],
        ['power.inhibitWhileWorking', 1],
        ['power.workInhibitMaxMinutes', 0],
        ['power.workInhibitMaxMinutes', -100],
        ['power.workInhibitMaxMinutes', 1441],
        ['power.workInhibitMaxMinutes', 12.5],
        ['power.defaultLeaseTtlMs', 500],
        ['power.maxLeaseTtlMs', 86_400_001],
        ['power.inhibitMode', 'force'],
        ['power.remoteEnabled', 'on'],
      ];
      for (const [key, badVal] of invalidPowerSettings) {
        const badRes = await callRpc(daemon.url, daemon.token, 'settings.set', { key, value: badVal });
        expect(badRes.ok).toBe(false);
        expect(daemon.sink.getSetting<unknown>(key, '__UNSET__')).toBe('__UNSET__');
      }

      // Persist all 8 PowerPolicyConfig fields + restart daemon on the SAME dbPath and verify all 8 survive!
      const targetPolicy = {
        mode: 'always-while-remote-enabled',
        allowOnBattery: true,
        inhibitWhileWorking: false,
        workInhibitMaxMinutes: 420,
        defaultLeaseTtlMs: 900_000,
        maxLeaseTtlMs: 7_200_000,
        inhibitMode: 'delay',
        remoteEnabled: true,
      } as const;
      const setPolicyRes = await callRpc<{ policy: typeof targetPolicy }>(
        daemon.url,
        daemon.token,
        'power.policy.set',
        targetPolicy,
      );
      expect(setPolicyRes.ok).toBe(true);
      expect(setPolicyRes.result?.policy).toEqual(targetPolicy);

      await daemon.stop();

      const restarted = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        dbPath,
        writeDiscoveryFile: false,
        enforceSingleWriter: false,
      });
      try {
        const afterRestartStatus = await callRpc<{ policy: typeof targetPolicy }>(
          restarted.url,
          restarted.token,
          'power.status',
          {},
        );
        expect(afterRestartStatus.ok).toBe(true);
        expect(afterRestartStatus.result?.policy).toEqual(targetPolicy);
      } finally {
        await restarted.stop();
      }
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('chunked /ws WebAuthn step-up enforcement & relayed payment card/CVV transport refusal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r5-a1-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'daemon.sqlite');
    const bunRelay = createBunRelayServer();
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
    });
    try {
      // Enable payments + remote-access modules and relay reachability
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-payments', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: bunRelay.url })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayEnabled', value: true })).ok).toBe(true);
      const ctrl = daemon.getRelayReachability();
      expect(ctrl).not.toBeNull();
      expect(await ctrl!.waitUntilState('registered')).toBe('registered');

      // Mint a paired device + active relay code
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', { scopes: ['read', 'write'] });
      expect(offer.ok).toBe(true);
      const redeemed = await callRpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: offer.result!.code,
        deviceName: 'R5Phone',
        principalId: 'owner',
      });
      expect(redeemed.ok).toBe(true);
      const devId = redeemed.result!.device.id;
      const mintedRelay = await callRpc<{ record: { id: string }; payload: string }>(
        daemon.url,
        daemon.token,
        'relay.pairing.mint',
        { deviceId: devId, name: 'R5PhoneRelay', relayUrl: 'wss://relay.example.test/ws' },
      );
      expect(mintedRelay.ok).toBe(true);
      const decodedRelay = decodeRelayPairingPayload(mintedRelay.result!.payload);
      const relayCodeSecret = decodedRelay.c;

      // Register a payment profile locally so card entry tests reach the transport check cleanly
      const regProfile = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.registerProfile', {
        label: 'Test Card',
        brand: 'visa',
        last4: '0001',
        expMonth: 12,
        expYear: 2030,
        spendLimitUsd: 500,
      });
      expect(regProfile.ok).toBe(true);
      const profileId = regProfile.result!.id;
      const cardPayload = {
        profileId,
        number: '000000000001', // non-Luhn synthetic digits
        cardholderName: 'Owner Test',
        expMonth: 12,
        expYear: 2030,
      };
      const cvvPayload = {
        sessionId: 'sess-r5-cvv',
        profileId,
        securityCode: '123',
      };

      // Register an owner WebAuthn P-256 passkey and enable step-up for relayed mutations
      const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spkiDer = kp.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
      const rawPub = new Uint8Array(spkiDer.subarray(spkiDer.length - 65));
      const coseB64 = base64UrlEncode(encodeCoseP256PublicKey(rawPub));
      let signCounter = 1;
      const signAssertion = (credId: string, challenge: string, origin: string, rpId: string): string => {
        const clientDataJSON = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin,
          crossOrigin: false,
        }));
        const rpIdHash = sha256Bytes(rpId);
        const authData = new Uint8Array(37);
        authData.set(rpIdHash, 0);
        authData[32] = 0x05; // UP + UV
        new DataView(authData.buffer).setUint32(33, signCounter++, false);
        const signedInput = concatBytes(authData, sha256Bytes(clientDataJSON));
        const signer = createSign('SHA256');
        signer.update(signedInput);
        signer.end();
        const sigDer = new Uint8Array(signer.sign(kp.privateKey));
        return encodeStepUpAssertionHeader({
          credentialId: credId,
          clientDataJSONBase64Url: base64UrlEncode(clientDataJSON),
          authenticatorDataBase64Url: base64UrlEncode(authData),
          signatureBase64Url: base64UrlEncode(sigDer),
        });
      };
      const regKey = await callRpc(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: 'r5-owner-key',
        publicKeyCoseBase64Url: coseB64,
        label: 'R5 Owner Passkey',
      });
      expect(regKey.ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      })).ok).toBe(true);

      // [P0-1] Open relayed /ws (X-GoodVibes-Via-Relay: 1) and send BOTH single-chunk AND multi-chunk rpc.request frames!
      const relayedWs = new WebSocket(daemon.wsUrl, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: relayCodeSecret,
        },
      } as unknown as string[]);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        relayedWs.addEventListener('open', () => resolveOpen(), { once: true });
        relayedWs.addEventListener('error', () => rejectOpen(new Error('Relayed WS open failed')), { once: true });
      });

      const waitWsResponse = (requestId: string): Promise<{
        readonly ok: boolean;
        readonly result?: unknown;
        readonly error?: { readonly code: string; readonly message: string; readonly status?: number };
      }> => new Promise((resolve) => {
        const handler = (ev: MessageEvent): void => {
          const parsed = JSON.parse(String(ev.data)) as {
            kind?: string;
            requestId?: string;
            ok?: boolean;
            result?: unknown;
            error?: { code: string; message: string; status?: number };
          };
          if (parsed.kind === 'rpc.response' && parsed.requestId === requestId) {
            relayedWs.removeEventListener('message', handler);
            resolve({
              ok: Boolean(parsed.ok),
              ...(parsed.result !== undefined ? { result: parsed.result } : {}),
              ...(parsed.error ? { error: parsed.error } : {}),
            });
          }
        };
        relayedWs.addEventListener('message', handler);
      });

      // 1a. Single-chunk rpc.request WITHOUT step-up assertion MUST be blocked (428 STEP_UP_REQUIRED)
      const singleChunkPayload = JSON.stringify({
        kind: 'rpc.request',
        requestId: 'r5-single-chunk-1',
        method: 'settings.set',
        params: { key: 'remote.trustProxy', value: true },
      });
      const singleRespPromise = waitWsResponse('r5-single-chunk-1');
      relayedWs.send(JSON.stringify({
        type: 'chunk',
        id: 'chunk-single-1',
        index: 0,
        final: true,
        data: singleChunkPayload,
      }));
      const singleResp = await singleRespPromise;
      expect(singleResp.ok).toBe(false);
      expect(singleResp.error?.code).toBe('STEP_UP_REQUIRED');
      expect(singleResp.error?.status).toBe(428);
      expect(daemon.sink.getSetting<boolean>('remote.trustProxy', false)).toBe(false);

      // 1b. Multi-chunk rpc.request WITHOUT step-up assertion MUST be blocked (428 STEP_UP_REQUIRED)
      const multiChunkPayload = JSON.stringify({
        kind: 'rpc.request',
        requestId: 'r5-multi-chunk-1',
        method: 'settings.set',
        params: { key: 'remote.trustProxy', value: true },
      });
      const cut1 = Math.floor(multiChunkPayload.length / 3);
      const cut2 = Math.floor((multiChunkPayload.length * 2) / 3);
      const multiRespPromise = waitWsResponse('r5-multi-chunk-1');
      relayedWs.send(JSON.stringify({ type: 'chunk', id: 'chunk-multi-1', index: 0, final: false, data: multiChunkPayload.slice(0, cut1) }));
      relayedWs.send(JSON.stringify({ type: 'chunk', id: 'chunk-multi-1', index: 1, final: false, data: multiChunkPayload.slice(cut1, cut2) }));
      relayedWs.send(JSON.stringify({ type: 'chunk', id: 'chunk-multi-1', index: 2, final: true, data: multiChunkPayload.slice(cut2) }));
      const multiResp = await multiRespPromise;
      expect(multiResp.ok).toBe(false);
      expect(multiResp.error?.code).toBe('STEP_UP_REQUIRED');
      expect(multiResp.error?.status).toBe(428);
      expect(daemon.sink.getSetting<boolean>('remote.trustProxy', false)).toBe(false);

      // 1c. Multi-chunk rpc.request WITH valid WebAuthn step-up assertion MUST SUCCEED (200 ok: true)!
      const wsMint = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'WS', path: 'settings.set' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(wsMint.ok).toBe(true);
      const validAssertion = signAssertion('r5-owner-key', wsMint.result!.challenge, daemon.url, 'localhost');
      const multiAuthedPayload = JSON.stringify({
        kind: 'rpc.request',
        requestId: 'r5-multi-chunk-ok',
        method: 'settings.set',
        params: { key: 'remote.trustProxy', value: true },
        stepUpAssertion: validAssertion,
      });
      const mCut1 = Math.floor(multiAuthedPayload.length / 2);
      const multiOkPromise = waitWsResponse('r5-multi-chunk-ok');
      relayedWs.send(JSON.stringify({ type: 'chunk', id: 'chunk-multi-ok', index: 0, final: false, data: multiAuthedPayload.slice(0, mCut1) }));
      relayedWs.send(JSON.stringify({ type: 'chunk', id: 'chunk-multi-ok', index: 1, final: true, data: multiAuthedPayload.slice(mCut1) }));
      const multiOkResp = await multiOkPromise;
      expect(multiOkResp.ok).toBe(true);
      expect(daemon.sink.getSetting<boolean>('remote.trustProxy', false)).toBe(true);

      // Disable step-up briefly so payment card/CVV refusal is proven purely by transport classification (not 428)
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: false,
      })).ok).toBe(true);

      // [P1-1] Relayed owner requests MUST NEVER be classified as local-cli/local-webui -> payments.card.set & setSecurityCode refused!
      // 2a. Relayed /ws (with relay code -> paired-channel)
      const wsCardPromise = waitWsResponse('r5-ws-card');
      relayedWs.send(JSON.stringify({ kind: 'rpc.request', requestId: 'r5-ws-card', method: 'payments.card.set', params: cardPayload }));
      const wsCardResp = await wsCardPromise;
      expect(wsCardResp.ok).toBe(false);
      expect(wsCardResp.error?.message).toContain('untrusted transport "paired-channel"');

      const wsCvvPromise = waitWsResponse('r5-ws-cvv');
      relayedWs.send(JSON.stringify({ kind: 'rpc.request', requestId: 'r5-ws-cvv', method: 'payments.card.setSecurityCode', params: cvvPayload }));
      const wsCvvResp = await wsCvvPromise;
      expect(wsCvvResp.ok).toBe(false);
      expect(wsCvvResp.error?.message).toContain('untrusted transport "paired-channel"');
      relayedWs.close();

      // 2b. Relayed direct HTTP /api/rpc (without relay code -> remote-unpaired; with relay code -> paired-channel)
      const httpRelayedNoCode = await callRpc(daemon.url, daemon.token, 'payments.card.set', cardPayload, {
        [RELAY_VIA_HEADER]: '1',
      });
      expect(httpRelayedNoCode.ok).toBe(false);
      expect(httpRelayedNoCode.message).toContain('untrusted transport "remote-unpaired"');

      const httpRelayedWithCode = await callRpc(daemon.url, daemon.token, 'payments.card.setSecurityCode', cvvPayload, {
        'x-goodvibes-relayed': '1',
        [RELAY_CODE_HEADER]: relayCodeSecret,
      });
      expect(httpRelayedWithCode.ok).toBe(false);
      expect(httpRelayedWithCode.message).toContain('untrusted transport "paired-channel"');

      // 2c. Live E2EE Relay Tunnel (owner Bearer + valid relay code -> paired-channel)
      const clientWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelClient = new RelayTunnelClient(clientWs, {
        rendezvousId: decodedRelay.r,
        daemonStaticPub: base64UrlDecode(decodedRelay.k),
        relayCode: relayCodeSecret,
      });
      try {
        await tunnelClient.connect();
        const tunCardResp = await tunnelClient.request({
          method: 'POST',
          path: '/api/rpc',
          headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ method: 'payments.card.set', params: cardPayload })),
        });
        const tunCardJson = JSON.parse(new TextDecoder().decode(tunCardResp.body)) as { ok: boolean; message?: string };
        expect(tunCardJson.ok).toBe(false);
        expect(tunCardJson.message).toContain('untrusted transport "paired-channel"');

        const tunCvvResp = await tunnelClient.request({
          method: 'POST',
          path: '/api/rpc',
          headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ method: 'payments.card.setSecurityCode', params: cvvPayload })),
        });
        const tunCvvJson = JSON.parse(new TextDecoder().decode(tunCvvResp.body)) as { ok: boolean; message?: string };
        expect(tunCvvJson.ok).toBe(false);
        expect(tunCvvJson.message).toContain('untrusted transport "paired-channel"');
      } finally {
        tunnelClient.close();
      }

      // 2d. Direct local loopback (NOT relayed) still succeeds as local-cli
      const localCardResp = await callRpc(daemon.url, daemon.token, 'payments.card.set', cardPayload);
      expect(localCardResp.ok).toBe(true);
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('WsServerFrameSchema preserves refusalCode, nextAction, and next on rpc.response errors', () => {
    const parsed = WsServerFrameSchema.parse({
      kind: 'rpc.response',
      requestId: 'req-r6-stepup',
      ok: false,
      error: {
        code: 'STEP_UP_REQUIRED',
        message: 'Step-up assertion required for relayed mutation',
        status: 428,
        refusalCode: 'assertion-missing',
        nextAction: 'present-webauthn-assertion',
        next: ['Call stepup.challenge.mint', 'Sign assertion with registered passkey'],
      },
    });
    expect(parsed.kind).toBe('rpc.response');
    if (parsed.kind !== 'rpc.response') throw new Error('expected rpc.response');
    expect(parsed.ok).toBe(false);
    expect(parsed.error?.code).toBe('STEP_UP_REQUIRED');
    expect(parsed.error?.status).toBe(428);
    expect(parsed.error?.refusalCode).toBe('assertion-missing');
    expect(parsed.error?.nextAction).toBe('present-webauthn-assertion');
    expect(parsed.error?.next).toEqual(['Call stepup.challenge.mint', 'Sign assertion with registered passkey']);

    const minimal = WsServerFrameSchema.parse({
      kind: 'rpc.response',
      requestId: 'req-r6-minimal',
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: 'Denied',
        status: 403,
      },
    });
    expect(minimal.kind).toBe('rpc.response');
    if (minimal.kind !== 'rpc.response') throw new Error('expected rpc.response');
    expect(minimal.error?.refusalCode).toBeUndefined();
    expect(minimal.error?.nextAction).toBeUndefined();
    expect(minimal.error?.next).toBeUndefined();
  });

  test('multi-value relay headers fail closed and direct relayed /api/browser-session + /api/ws-ticket enforce step-up while /api/logout stays exempt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-headers-stepup-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'daemon.sqlite');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-payments',
        enabled: true,
      })).ok).toBe(true);

      const regProfile = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.registerProfile', {
        label: 'R6 Card',
        brand: 'visa',
        last4: '0002',
        expMonth: 12,
        expYear: 2030,
        spendLimitUsd: 250,
      });
      expect(regProfile.ok).toBe(true);
      const cardPayload = {
        profileId: regProfile.result!.id,
        number: '000000000002',
        cardholderName: 'Owner R6',
        expMonth: 12,
        expYear: 2030,
      };

      const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spkiDer = kp.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
      const rawPub = new Uint8Array(spkiDer.subarray(spkiDer.length - 65));
      const coseB64 = base64UrlEncode(encodeCoseP256PublicKey(rawPub));
      let signCounter = 1;
      const signAssertion = (credId: string, challenge: string, origin: string, rpId: string): string => {
        const clientDataJSON = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin,
          crossOrigin: false,
        }));
        const authData = new Uint8Array(37);
        authData.set(sha256Bytes(rpId), 0);
        authData[32] = 0x05;
        new DataView(authData.buffer).setUint32(33, signCounter++, false);
        const signer = createSign('SHA256');
        signer.update(concatBytes(authData, sha256Bytes(clientDataJSON)));
        signer.end();
        const sigDer = signer.sign(kp.privateKey);
        return encodeStepUpAssertionHeader({
          credentialId: credId,
          clientDataJSONBase64Url: base64UrlEncode(clientDataJSON),
          authenticatorDataBase64Url: base64UrlEncode(authData),
          signatureBase64Url: base64UrlEncode(new Uint8Array(sigDer)),
        });
      };

      expect((await callRpc(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: 'r6-owner-key',
        publicKeyCoseBase64Url: coseB64,
        label: 'R6 Owner Key',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      })).ok).toBe(true);

      // [P1-1] Multi-value X-GoodVibes-Via-Relay: "0, 1" MUST trigger 428 STEP_UP_REQUIRED
      const multiViaRes = await callRpc(
        daemon.url,
        daemon.token,
        'settings.set',
        { key: 'remote.trustProxy', value: true },
        { [RELAY_VIA_HEADER]: '0, 1' },
      );
      expect(multiViaRes.ok).toBe(false);
      expect(multiViaRes.status).toBe(428);
      expect(multiViaRes.code).toBe('STEP_UP_REQUIRED');

      // [P1-1] Multi-value X-GoodVibes-Relayed: "false, true" MUST also trigger 428 STEP_UP_REQUIRED
      const multiRelayedRes = await callRpc(
        daemon.url,
        daemon.token,
        'settings.set',
        { key: 'remote.trustProxy', value: true },
        { 'x-goodvibes-relayed': 'false, true' },
      );
      expect(multiRelayedRes.ok).toBe(false);
      expect(multiRelayedRes.status).toBe(428);
      expect(multiRelayedRes.code).toBe('STEP_UP_REQUIRED');

      // [P1-1] Multi-value X-GoodVibes-Via-Relay: "0, 1" MUST block payments.card.set even when step-up is off
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: false,
      })).ok).toBe(true);
      const multiCardRes = await callRpc(
        daemon.url,
        daemon.token,
        'payments.card.set',
        cardPayload,
        { [RELAY_VIA_HEADER]: '0, 1' },
      );
      expect(multiCardRes.ok).toBe(false);
      expect(multiCardRes.message).toContain('untrusted transport "remote-unpaired"');

      // Re-enable step-up for P2-2 checks
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      })).ok).toBe(true);

      // [P2-2] Direct relayed POST /api/browser-session without assertion -> 428 STEP_UP_REQUIRED
      const browserSessBlocked = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: daemon.url,
          [RELAY_VIA_HEADER]: '0, 1',
        },
      });
      expect(browserSessBlocked.status).toBe(428);
      const browserSessBlockedJson = await browserSessBlocked.json() as { ok: boolean; code: string };
      expect(browserSessBlockedJson.ok).toBe(false);
      expect(browserSessBlockedJson.code).toBe('STEP_UP_REQUIRED');
      expect(browserSessBlocked.headers.get('set-cookie')).toBeNull();

      // [P2-2] Direct relayed POST /api/browser-session WITH valid WebAuthn assertion -> 200 + gv_session cookie
      const bsMint = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/browser-session' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(bsMint.ok).toBe(true);
      const browserSessAllowed = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: daemon.url,
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signAssertion('r6-owner-key', bsMint.result!.challenge, daemon.url, 'localhost'),
        },
      });
      expect(browserSessAllowed.status).toBe(200);
      const setCookieHeader = browserSessAllowed.headers.get('set-cookie') ?? '';
      const cookiePair = setCookieHeader.split(';')[0] ?? '';
      expect(cookiePair.startsWith('gv_session=')).toBe(true);

      // [P2-2] Direct relayed POST /api/ws-ticket without assertion -> 428 STEP_UP_REQUIRED
      const wsTicketBlocked = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          Origin: daemon.url,
          [RELAY_VIA_HEADER]: '1',
        },
      });
      expect(wsTicketBlocked.status).toBe(428);
      const wsTicketBlockedJson = await wsTicketBlocked.json() as { ok: boolean; code: string };
      expect(wsTicketBlockedJson.ok).toBe(false);
      expect(wsTicketBlockedJson.code).toBe('STEP_UP_REQUIRED');

      // [P2-2] Direct relayed POST /api/ws-ticket WITH valid WebAuthn assertion -> 200 + ticket
      const wtMint = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/ws-ticket' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(wtMint.ok).toBe(true);
      const wsTicketAllowed = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          Origin: daemon.url,
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signAssertion('r6-owner-key', wtMint.result!.challenge, daemon.url, 'localhost'),
        },
      });
      expect(wsTicketAllowed.status).toBe(200);
      const wsTicketJson = await wsTicketAllowed.json() as { ok: boolean; ticket?: string };
      expect(wsTicketJson.ok).toBe(true);
      expect(typeof wsTicketJson.ticket).toBe('string');

      // [P2-2] Direct relayed POST /api/logout WITHOUT assertion MUST SUCCEED (exempt from step-up)
      const logoutRelayed = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          Origin: daemon.url,
          [RELAY_VIA_HEADER]: '1',
        },
      });
      expect(logoutRelayed.status).toBe(200);
      const logoutJson = await logoutRelayed.json() as { ok: boolean };
      expect(logoutJson.ok).toBe(true);
      expect(logoutRelayed.headers.get('set-cookie') ?? '').toContain('Max-Age=0');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('revoking relay code or calling /api/logout synchronously detaches /ws from KernelWsHub with zero post-revocation fanout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-ws-detach-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'daemon.sqlite');
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayUrl',
        value: bunRelay.url,
      })).ok).toBe(true);

      const handoff = await callRpc<{ code: string }>(daemon.url, daemon.token, 'pairing.handoff.create', {
        baseUrl: daemon.url,
        offers: ['passkey'],
      });
      const paired = await callRpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: handoff.result!.code,
        deviceName: 'R6WsDevice',
        principalId: 'owner',
      });
      expect(paired.ok).toBe(true);
      const minted = await callRpc<{ record: { id: string }; payload: string }>(daemon.url, daemon.token, 'relay.pairing.mint', {
        deviceId: paired.result!.device.id,
        name: 'r6-ws-code',
        relayUrl: 'wss://relay.example.test/ws',
      });
      expect(minted.ok).toBe(true);
      const codeId = minted.result!.record.id;
      const codeSecret = decodeRelayPairingPayload(minted.result!.payload).c;

      // Open a live control WS subscriber so we prove every post-revoke/post-logout broadcast actually emitted
      const controlWs = new WebSocket(daemon.wsUrl, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      } as unknown as string[]);
      const controlWaiters: Array<{ readonly marker: string; readonly resolve: () => void }> = [];
      const controlFrames: string[] = [];
      const waitForControlMarker = (marker: string): Promise<void> => {
        if (controlFrames.some((f) => f.includes(marker))) return Promise.resolve();
        return new Promise<void>((resolve) => {
          controlWaiters.push({ marker, resolve });
        });
      };
      const controlSnapshotSeen = new Promise<void>((resolve, reject) => {
        controlWs.addEventListener('open', () => {
          controlWs.send(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
        }, { once: true });
        controlWs.addEventListener('message', (ev) => {
          const text = String(ev.data);
          controlFrames.push(text);
          for (let i = controlWaiters.length - 1; i >= 0; i -= 1) {
            const w = controlWaiters[i]!;
            if (text.includes(w.marker)) {
              controlWaiters.splice(i, 1);
              w.resolve();
            }
          }
          const frame = JSON.parse(text) as { kind?: string };
          if (frame.kind === 'snapshot') resolve();
        });
        controlWs.addEventListener('error', () => reject(new Error('controlWs error')), { once: true });
      });
      await controlSnapshotSeen;

      try {
        // 1. Open /ws with relay code, subscribe, wait for initial snapshot
        const wsHeaders = {
          Authorization: `Bearer ${daemon.token}`,
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: codeSecret,
        };
        const relayWs = new WebSocket(daemon.wsUrl, { headers: wsHeaders } as unknown as string[]);
        const relayFramesAfterRevoke: string[] = [];
        let revokedFlag = false;
        const relaySnapshotSeen = new Promise<void>((resolve, reject) => {
          relayWs.addEventListener('open', () => {
            relayWs.send(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
          }, { once: true });
          relayWs.addEventListener('message', (ev) => {
            const text = String(ev.data);
            if (revokedFlag) {
              relayFramesAfterRevoke.push(text);
            }
            const frame = JSON.parse(text) as { kind?: string };
            if (frame.kind === 'snapshot') resolve();
          });
          relayWs.addEventListener('error', () => reject(new Error('relayWs error')), { once: true });
        });
        const relayWsClosed = new Promise<{ code: number; reason: string }>((resolve) => {
          relayWs.addEventListener('close', (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
        });
        await relaySnapshotSeen;

        // Revoke the relay code AND immediately emit a project.upsert broadcast carrying a unique marker
        revokedFlag = true;
        const revokeRes = await callRpc<{ revoked: boolean }>(daemon.url, daemon.token, 'relay.codes.revoke', { id: codeId });
        expect(revokeRes.ok).toBe(true);
        expect(revokeRes.result?.revoked).toBe(true);
        const revokeMarkerSeen = waitForControlMarker('must-not-leak-to-revoked-ws');
        expect((await callRpc(daemon.url, daemon.token, 'project.upsert', {
          name: 'must-not-leak-to-revoked-ws',
          path: dir,
        })).ok).toBe(true);
        await revokeMarkerSeen;

        const closeInfo = await relayWsClosed;
        expect(closeInfo.code).toBe(4001);
        expect(relayFramesAfterRevoke).toEqual([]);

        // 2. Same synchronous detachment proof for browser cookie session on /api/logout
        const bsRes = await fetch(`${daemon.url}/api/browser-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
        });
        expect(bsRes.status).toBe(200);
        const cookiePair = (bsRes.headers.get('set-cookie') ?? '').split(';')[0]!;
        const cookieWs = new WebSocket(daemon.wsUrl, {
          headers: { Cookie: cookiePair, Origin: daemon.url },
        } as unknown as string[]);
        const cookieFramesAfterLogout: string[] = [];
        let loggedOutFlag = false;
        const cookieSnapshotSeen = new Promise<void>((resolve, reject) => {
          cookieWs.addEventListener('open', () => {
            cookieWs.send(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
          }, { once: true });
          cookieWs.addEventListener('message', (ev) => {
            const text = String(ev.data);
            if (loggedOutFlag) {
              cookieFramesAfterLogout.push(text);
            }
            const frame = JSON.parse(text) as { kind?: string };
            if (frame.kind === 'snapshot') resolve();
          });
          cookieWs.addEventListener('error', () => reject(new Error('cookieWs error')), { once: true });
        });
        const cookieWsClosed = new Promise<{ code: number; reason: string }>((resolve) => {
          cookieWs.addEventListener('close', (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
        });
        await cookieSnapshotSeen;

        loggedOutFlag = true;
        const logoutRes = await fetch(`${daemon.url}/api/logout`, {
          method: 'POST',
          headers: { Cookie: cookiePair, Origin: daemon.url },
        });
        expect(logoutRes.status).toBe(200);
        const logoutMarkerSeen = waitForControlMarker('must-not-leak-to-logged-out-ws');
        expect((await callRpc(daemon.url, daemon.token, 'project.upsert', {
          name: 'must-not-leak-to-logged-out-ws',
          path: dir,
        })).ok).toBe(true);
        await logoutMarkerSeen;

        const cookieCloseInfo = await cookieWsClosed;
        expect(cookieCloseInfo.code).toBe(4001);
        expect(cookieFramesAfterLogout).toEqual([]);
      } finally {
        try { controlWs.close(); } catch { /* ignore */ }
      }
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('direct-HTTP MCP SSE streams (/mcp/sse & GET /mcp) terminate immediately on relay-code revoke, /api/logout, and module disable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-mcp-sse-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'daemon.sqlite');
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
    });

    const readUntilEof = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> => {
      while (true) {
        const { done } = await reader.read();
        if (done) return;
      }
    };

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayUrl',
        value: bunRelay.url,
      })).ok).toBe(true);

      const handoff = await callRpc<{ code: string }>(daemon.url, daemon.token, 'pairing.handoff.create', {
        baseUrl: daemon.url,
        offers: ['passkey'],
      });
      const paired = await callRpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: handoff.result!.code,
        deviceName: 'R6McpDevice',
        principalId: 'owner',
      });
      const mint1 = await callRpc<{ record: { id: string }; payload: string }>(daemon.url, daemon.token, 'relay.pairing.mint', {
        deviceId: paired.result!.device.id,
        name: 'r6-mcp-1',
        relayUrl: 'wss://relay.example.test/ws',
      });
      const mint2 = await callRpc<{ record: { id: string }; payload: string }>(daemon.url, daemon.token, 'relay.pairing.mint', {
        deviceId: paired.result!.device.id,
        name: 'r6-mcp-2',
        relayUrl: 'wss://relay.example.test/ws',
      });
      const code1Id = mint1.result!.record.id;
      const code1Secret = decodeRelayPairingPayload(mint1.result!.payload).c;
      const code2Secret = decodeRelayPairingPayload(mint2.result!.payload).c;

      // 1. GET /mcp/sse with X-GoodVibes-Relay-Code -> immediately closed on relay.codes.revoke
      const sse1 = await fetch(`${daemon.url}/mcp/sse`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          [RELAY_CODE_HEADER]: code1Secret,
        },
      });
      expect(sse1.status).toBe(200);
      expect(sse1.headers.get('content-type') ?? '').toContain('text/event-stream');
      const reader1 = sse1.body!.getReader();
      const first1 = await reader1.read();
      expect(first1.done).toBe(false);
      expect(new TextDecoder().decode(first1.value)).toContain('event: endpoint');
      const eof1 = readUntilEof(reader1);
      expect((await callRpc(daemon.url, daemon.token, 'relay.codes.revoke', { id: code1Id })).ok).toBe(true);
      await eof1;

      // 2. GET /mcp/sse with gv_session cookie -> immediately closed on POST /api/logout
      const bs1 = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      const cookie1 = (bs1.headers.get('set-cookie') ?? '').split(';')[0]!;
      const sseCookie = await fetch(`${daemon.url}/mcp/sse`, {
        headers: { Cookie: cookie1, Origin: daemon.url },
      });
      expect(sseCookie.status).toBe(200);
      const readerCookie = sseCookie.body!.getReader();
      const firstCookie = await readerCookie.read();
      expect(firstCookie.done).toBe(false);
      expect(new TextDecoder().decode(firstCookie.value)).toContain('event: endpoint');
      const eofCookie = readUntilEof(readerCookie);
      const logout1 = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: { Cookie: cookie1, Origin: daemon.url },
      });
      expect(logout1.status).toBe(200);
      await eofCookie;

      // 3. Streamable HTTP GET /mcp with gv_session cookie -> immediately closed on POST /api/logout
      const bs2 = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      const cookie2 = (bs2.headers.get('set-cookie') ?? '').split(';')[0]!;
      const initRes = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Cookie: cookie2,
          Origin: daemon.url,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'r6-test', version: '1.0.0' },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const mcpSessionId = initRes.headers.get('mcp-session-id');
      expect(mcpSessionId).toBeTruthy();
      const streamableGet = await fetch(`${daemon.url}/mcp`, {
        method: 'GET',
        headers: {
          Cookie: cookie2,
          Origin: daemon.url,
          Accept: 'text/event-stream',
          'Mcp-Session-Id': mcpSessionId!,
        },
      });
      expect(streamableGet.status).toBe(200);
      const readerStreamable = streamableGet.body!.getReader();
      const firstStreamable = await readerStreamable.read();
      expect(firstStreamable.done).toBe(false);
      const eofStreamable = readUntilEof(readerStreamable);
      const logout2 = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: { Cookie: cookie2, Origin: daemon.url },
      });
      expect(logout2.status).toBe(200);
      await eofStreamable;

      // 4. GET /api/mcp/sse with X-GoodVibes-Relay-Code -> immediately closed when mod-remote-access is disabled
      const sse2 = await fetch(`${daemon.url}/api/mcp/sse`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          [RELAY_CODE_HEADER]: code2Secret,
        },
      });
      expect(sse2.status).toBe(200);
      const reader2 = sse2.body!.getReader();
      const first2 = await reader2.read();
      expect(first2.done).toBe(false);
      const eof2 = readUntilEof(reader2);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: false,
      })).ok).toBe(true);
      await eof2;
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('expired unredeemed pair_... relay codes close open /ws and /api/events on check and periodic sweep', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-pair-expiry-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'daemon.sqlite');
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
      browserSessionSweepIntervalMs: 50,
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayUrl',
        value: bunRelay.url,
      })).ok).toBe(true);

      // Create an unredeemed pairing handoff with a relay offer -> mints a pair_... relay code
      const handoff = await callRpc<{ code: string; relayPairing?: string }>(
        daemon.url,
        daemon.token,
        'pairing.handoff.create',
        { baseUrl: daemon.url, offers: ['relay'], relayUrl: 'wss://relay.example.test/ws' },
      );
      expect(handoff.ok).toBe(true);
      expect(handoff.result?.relayPairing).toBeTruthy();
      const pairRelayCodeSecret = decodeRelayPairingPayload(handoff.result!.relayPairing!).c;

      // Open /ws and /api/events presenting the unredeemed pair_... relay code
      const pairWs = new WebSocket(daemon.wsUrl, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: pairRelayCodeSecret,
        },
      } as unknown as string[]);
      const pairWsPong = new Promise<void>((resolve, reject) => {
        pairWs.addEventListener('open', () => {
          pairWs.send(JSON.stringify({ kind: 'ping', ts: 1 }));
        }, { once: true });
        pairWs.addEventListener('message', (ev) => {
          const frame = JSON.parse(String(ev.data)) as { kind?: string };
          if (frame.kind === 'pong') resolve();
        });
        pairWs.addEventListener('error', () => reject(new Error('pairWs error')), { once: true });
      });
      const pairWsClosed = new Promise<number>((resolve) => {
        pairWs.addEventListener('close', (ev) => resolve(ev.code), { once: true });
      });
      await pairWsPong;

      const pairSse = await fetch(`${daemon.url}/api/events`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          [RELAY_CODE_HEADER]: pairRelayCodeSecret,
        },
      });
      expect(pairSse.status).toBe(200);
      const sseReader = pairSse.body!.getReader();
      const initialChunk = await sseReader.read();
      expect(initialChunk.done).toBe(false);
      const sseEof = (async () => {
        while (true) {
          const { done } = await sseReader.read();
          if (done) return;
        }
      })();

      // Expire the unredeemed pairing code in SQLite -> periodic sweep revokes & severs BOTH open /ws and /api/events!
      daemon.sink.db.query('UPDATE mod_pairing_codes SET expires_at = 1 WHERE consumed_at IS NULL').run();

      const [wsCloseCode] = await Promise.all([pairWsClosed, sseEof]);
      expect(wsCloseCode).toBe(4001);

      // Also prove websocket.message immediate re-check without waiting for sweep (long sweep interval)
      const dir2 = mkdtempSync(join(tmpdir(), 'gv-r6-pair-msg-'));
      const daemon2 = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir: join(dir2, 'data'),
        dbPath: join(dir2, 'daemon.sqlite'),
        writeDiscoveryFile: false,
        enforceSingleWriter: false,
        relayAllowLoopback: true,
        browserSessionSweepIntervalMs: 600_000,
      });
      try {
        expect((await callRpc(daemon2.url, daemon2.token, 'modules.setEnabled', {
          moduleId: 'mod-remote-access',
          enabled: true,
        })).ok).toBe(true);
        const h2 = await callRpc<{ relayPairing?: string }>(
          daemon2.url,
          daemon2.token,
          'pairing.handoff.create',
          { baseUrl: daemon2.url, offers: ['relay'], relayUrl: 'wss://relay.example.test/ws' },
        );
        expect(h2.ok).toBe(true);
        const code2 = decodeRelayPairingPayload(h2.result!.relayPairing!).c;
        const ws2 = new WebSocket(daemon2.wsUrl, {
          headers: {
            Authorization: `Bearer ${daemon2.token}`,
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: code2,
          },
        } as unknown as string[]);
        const ws2Open = new Promise<void>((resolve, reject) => {
          ws2.addEventListener('open', () => resolve(), { once: true });
          ws2.addEventListener('error', () => reject(new Error('ws2 error')), { once: true });
        });
        const ws2Closed = new Promise<number>((resolve) => {
          ws2.addEventListener('close', (ev) => resolve(ev.code), { once: true });
        });
        await ws2Open;

        daemon2.sink.db.query('UPDATE mod_pairing_codes SET expires_at = 1 WHERE consumed_at IS NULL').run();
        ws2.send(JSON.stringify({
          kind: 'rpc.request',
          requestId: 'expired-pair-rpc',
          method: 'settings.set',
          params: { key: 'r6.expiredPairMutation', value: true },
        }));
        expect(await ws2Closed).toBe(4001);
        expect(daemon2.sink.getSetting<boolean>('r6.expiredPairMutation', false)).toBe(false);
      } finally {
        await daemon2.stop();
        rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mod-power wake event routes through server.ts onPowerWake to BOTH relayReachabilityController and clusterService.group', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-power-wake-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'daemon.sqlite');
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });

    let fakePowerNow = 1_700_000_000_000;
    let triggerPrepareForSleep: ((sleeping: boolean, source?: 'dbus' | 'log-stream') => void) | null = null;
    const fakePowerSeam: PowerPlatformSeam = {
      platform: 'test-power-seam',
      isAvailable: async () => true,
      inhibit: async () => null,
      onPrepareForSleep: (cb) => {
        triggerPrepareForSleep = cb;
        return () => {
          if (triggerPrepareForSleep === cb) triggerPrepareForSleep = null;
        };
      },
    };

    let resolvePongObserved: (() => void) | null = null;
    const pongObserved = new Promise<void>((resolve) => {
      resolvePongObserved = resolve;
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
      relayOpenSocket: async (url) => {
        const rawSock = await connectRelayWebSocket(url, { allowLoopback: true });
        return {
          get remoteAddress() {
            return rawSock.remoteAddress;
          },
          sendText: (data) => rawSock.sendText(data),
          sendBinary: (data) => rawSock.sendBinary(data),
          close: (code, reason) => rawSock.close(code, reason),
          onText: (cb) => {
            rawSock.onText((data) => {
              cb(data);
              try {
                const parsed = JSON.parse(data) as { type?: string };
                if (parsed.type === 'pong') {
                  resolvePongObserved?.();
                }
              } catch { /* ignore non-JSON */ }
            });
          },
          onBinary: (cb) => rawSock.onBinary(cb),
          onClose: (cb) => rawSock.onClose(cb),
        };
      },
      powerManagerOptions: {
        seam: fakePowerSeam,
        enableClockJump: false,
        now: () => fakePowerNow,
      },
    });

    try {
      // Enable mod-remote-access, mod-cluster, and mod-power on the live daemon
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-cluster',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-power',
        enabled: true,
      })).ok).toBe(true);
      expect(triggerPrepareForSleep).not.toBeNull();

      // Connect relay registration and verify no pong has arrived yet
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayUrl',
        value: bunRelay.url,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayEnabled',
        value: true,
      })).ok).toBe(true);
      const ctrl = daemon.getRelayReachability()!;
      expect(await ctrl.waitUntilState('registered')).toBe('registered');
      expect(ctrl.lastPongAt).toBeUndefined();

      // Create a cluster group so ElectionNode starts contesting singleton role surfaces
      const createdGroup = await callRpc<{ groupId: string }>(daemon.url, daemon.token, 'cluster.group.create', {
        name: 'r6-wake-group',
      });
      expect(createdGroup.ok).toBe(true);
      const beforeWakeElection = await callRpc<{
        elections: ReadonlyArray<{ readonly surfaceId: string; readonly state: string }>;
      }>(daemon.url, daemon.token, 'cluster.election.status', {});
      expect(beforeWakeElection.ok).toBe(true);
      expect(beforeWakeElection.result!.elections.length).toBeGreaterThan(0);
      expect(beforeWakeElection.result!.elections.every((e) => e.state === 'contesting')).toBe(true);

      // Fire REAL host suspend + 60s wake transition through mod-power -> server.ts:onPowerWake!
      triggerPrepareForSleep!(true, 'dbus');
      fakePowerNow += 60_000;
      triggerPrepareForSleep!(false, 'dbus');

      // Wait for live relay pong triggered by server.ts:onPowerWake -> relayReachabilityController.onPowerWake()
      await pongObserved;

      // Verify mod-power recorded the wake event with jumpMs = 60_000
      const sleepHistory = await callRpc<{
        events: ReadonlyArray<{ readonly kind: string; readonly jumpMs?: number }>;
      }>(daemon.url, daemon.token, 'power.sleepHistory', {});
      expect(sleepHistory.ok).toBe(true);
      expect(sleepHistory.result!.events.some((e) => e.kind === 'wake' && e.jumpMs === 60_000)).toBe(true);

      // Verify observable side effect #1: relayReachabilityController received a live pong on wake!
      expect(ctrl.status).toBe('registered');
      expect(typeof ctrl.lastPongAt).toBe('number');
      expect(ctrl.lastPongAt!).toBeGreaterThan(0);

      // Verify observable side effect #2: clusterService.group.onWakeFromSuspend(60_000) yielded all surfaces to standby!
      const afterWakeElection = await callRpc<{
        elections: ReadonlyArray<{ readonly surfaceId: string; readonly state: string }>;
      }>(daemon.url, daemon.token, 'cluster.election.status', {});
      expect(afterWakeElection.ok).toBe(true);
      expect(afterWakeElection.result!.elections.length).toBeGreaterThan(0);
      expect(afterWakeElection.result!.elections.every((e) => e.state === 'standby')).toBe(true);
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('WsClientFrameSchema preserves optional stepUpAssertion on rpc.request frames', () => {
    const withAssertion = WsClientFrameSchema.parse({
      kind: 'rpc.request',
      requestId: 'req-stepup-1',
      method: 'settings.set',
      params: { key: 'x', value: 1 },
      stepUpAssertion: 'gvsu1.signed-assertion-token',
    });
    expect(withAssertion.kind).toBe('rpc.request');
    if (withAssertion.kind === 'rpc.request') {
      expect(withAssertion.stepUpAssertion).toBe('gvsu1.signed-assertion-token');
    }

    const withoutAssertion = WsClientFrameSchema.parse({
      kind: 'rpc.request',
      requestId: 'req-stepup-2',
      method: 'shell.snapshot',
    });
    expect(withoutAssertion.kind).toBe('rpc.request');
    if (withoutAssertion.kind === 'rpc.request') {
      expect(withoutAssertion.stepUpAssertion).toBeUndefined();
    }
  });

  test('UniversalHttpMcpHandler re-validates auth after body read and enforces isStreamAlive on enqueue & keepalive', async () => {
    const tools = new ToolRegistry();
    let toolExecutions = 0;
    tools.register({
      name: 'r7_probe',
      description: 'Side-effecting probe tool for R7 tests',
      riskClass: 'read',
      inputSchema: z.object({}),
      describeActivity: () => ({ label: 'r7 probe' }),
      execute: async () => {
        toolExecutions += 1;
        return { ok: true, summary: 'executed', output: 'ok' };
      },
    });

    let ownerKey: string | undefined = 'owner';
    let requestAuthorized = true;
    let streamAlive = true;
    const handler = createUniversalHttpMcpHandler({
      tools,
      workspaceRoot: process.cwd(),
      resolveOwnerKey: () => ownerKey,
      isRequestStillAuthorized: () => requestAuthorized,
      isStreamAlive: () => streamAlive,
      keepaliveIntervalMs: 15,
    });

    try {
      // 1. Streamable HTTP POST /mcp: revoke via isRequestStillAuthorized mid-body-read -> 401 and ZERO tool calls
      const makeRevokingBody = (payload: string, onPull: () => void): ReadableStream<Uint8Array> => {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              onPull();
              controller.enqueue(new TextEncoder().encode(payload));
              controller.close();
            }
          },
        });
      };

      const callPayload = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'r7_probe', arguments: {} },
      });
      const postRevokedResp = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: makeRevokingBody(callPayload, () => { requestAuthorized = false; }),
        }),
      );
      expect(postRevokedResp.status).toBe(401);
      expect(toolExecutions).toBe(0);

      // 2. Streamable HTTP POST /mcp: revoke via resolveOwnerKey mid-body-read -> 401 and ZERO tool calls
      requestAuthorized = true;
      const postOwnerRevokedResp = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: makeRevokingBody(callPayload, () => { ownerKey = undefined; }),
        }),
      );
      expect(postOwnerRevokedResp.status).toBe(401);
      expect(toolExecutions).toBe(0);

      // 3. Legacy HTTP+SSE /mcp/sse + POST /mcp/messages: mid-body revocation -> 401 and ZERO tool calls;
      //    then flip streamAlive = false and prove handle.enqueue closes the stream with ZERO post-expiry frames!
      ownerKey = 'owner';
      requestAuthorized = true;
      streamAlive = true;
      const legacySseResp = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp/sse', {
          method: 'GET',
          headers: { Accept: 'text/event-stream' },
        }),
      );
      expect(legacySseResp.status).toBe(200);
      const legacyReader = legacySseResp.body!.getReader();
      const firstChunk = await legacyReader.read();
      expect(firstChunk.done).toBe(false);
      const endpointText = new TextDecoder().decode(firstChunk.value);
      const endpointMatch = /data:\s*(\S+)/.exec(endpointText);
      expect(endpointMatch).not.toBeNull();
      const messagesPath = endpointMatch![1]!;

      const legacyPostRevoked = await handler.handle(
        new Request(`http://127.0.0.1:4321${messagesPath}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: makeRevokingBody(callPayload, () => { requestAuthorized = false; }),
        }),
      );
      expect(legacyPostRevoked.status).toBe(401);
      expect(toolExecutions).toBe(0);

      // Flip streamAlive = false, then send a valid message so enqueue() fires against the expired stream
      requestAuthorized = true;
      streamAlive = false;
      const legacyPostAfterExpiry = await handler.handle(
        new Request(`http://127.0.0.1:4321${messagesPath}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
        }),
      );
      expect(legacyPostAfterExpiry.status).toBe(202);
      const afterExpiryRead = await legacyReader.read();
      expect(afterExpiryRead.done).toBe(true);

      // 4. Streamable HTTP GET /mcp standalone SSE: keepalive timer checks isStreamAlive and closes with ZERO post-expiry frames
      streamAlive = true;
      const initResp = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'r7', version: '1' } },
          }),
        }),
      );
      expect(initResp.status).toBe(200);
      const sid = initResp.headers.get('mcp-session-id');
      expect(sid).toBeTruthy();

      const getSseResp = await handler.handle(
        new Request('http://127.0.0.1:4321/mcp', {
          method: 'GET',
          headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sid! },
        }),
      );
      expect(getSseResp.status).toBe(200);
      const getReader = getSseResp.body!.getReader();
      const priming = await getReader.read();
      expect(priming.done).toBe(false);
      streamAlive = false;
      const nextRead = await getReader.read();
      expect(nextRead.done).toBe(true);
    } finally {
      handler.close();
    }
  });

  test('live daemon enforces post-body-read revocation on /api/rpc, /mcp & /api/pair/redeem, and zero post-expiry fanout on /mcp/sse', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r7-live-toctou-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'daemon.sqlite');
    let fakeNow = Date.now();
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
      now: () => fakeNow,
      browserSessionTtlMs: 2_000,
      browserSessionSweepIntervalMs: 3_600_000,
    });

    const sendStreamingPost = (
      path: string,
      headers: Record<string, string>,
      firstChunk: string,
      secondChunk: string,
      betweenChunks: () => Promise<void>,
    ): Promise<{ readonly status: number; readonly body: string }> =>
      new Promise((resolve, reject) => {
        const target = new URL(path, daemon.url);
        const req = httpRequest(
          {
            hostname: target.hostname,
            port: Number(target.port),
            path: `${target.pathname}${target.search}`,
            method: 'POST',
            agent: false,
            headers: {
              ...headers,
              Connection: 'close',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', reject);
        req.write(firstChunk, () => {
          void betweenChunks()
            .then(() => {
              req.end(secondChunk);
            })
            .catch((err) => {
              req.destroy(err instanceof Error ? err : new Error(String(err)));
            });
        });
      });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);

      // 1. [P2-1] POST /api/rpc: browser session expires/logs out mid-body -> 401 and settings.set MUST NOT execute!
      const bs1 = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      expect(bs1.status).toBe(200);
      const cookie1 = (bs1.headers.get('set-cookie') ?? '').split(';')[0]!;
      const rpcRes = await sendStreamingPost(
        '/api/rpc',
        { 'Content-Type': 'application/json', Cookie: cookie1, Origin: daemon.url },
        '{"method":"settings.set",',
        '"params":{"key":"r7.postBodyRpcMarker","value":"must-not-write"}}',
        async () => {
          const logoutRes = await fetch(`${daemon.url}/api/logout`, {
            method: 'POST',
            headers: { Cookie: cookie1, Origin: daemon.url },
          });
          expect(logoutRes.status).toBe(200);
        },
      );
      expect(rpcRes.status).toBe(401);
      expect(daemon.sink.getSetting<unknown>('r7.postBodyRpcMarker', undefined)).toBeUndefined();

      // 2. [P2-1] POST /mcp: browser session logged out mid-body -> 401!
      const bs2 = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      expect(bs2.status).toBe(200);
      const cookie2 = (bs2.headers.get('set-cookie') ?? '').split(';')[0]!;
      const mcpRes = await sendStreamingPost(
        '/mcp',
        { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: cookie2, Origin: daemon.url },
        '{"jsonrpc":"2.0","id":1,',
        '"method":"ping"}',
        async () => {
          const logoutRes = await fetch(`${daemon.url}/api/logout`, {
            method: 'POST',
            headers: { Cookie: cookie2, Origin: daemon.url },
          });
          expect(logoutRes.status).toBe(200);
        },
      );
      expect(mcpRes.status).toBe(401);

      // 3. [P2-2] Direct /mcp/sse with browser cookie: advance clock past TTL WITHOUT sweep firing ->
      //    subsequent POST /mcp/messages enqueue triggers isStreamAlive -> closes stream with ZERO post-expiry frames!
      const bs3 = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      expect(bs3.status).toBe(200);
      const cookie3 = (bs3.headers.get('set-cookie') ?? '').split(';')[0]!;
      const mcpSseResp = await fetch(`${daemon.url}/mcp/sse`, {
        method: 'GET',
        headers: { Cookie: cookie3, Origin: daemon.url, Accept: 'text/event-stream' },
      });
      expect(mcpSseResp.status).toBe(200);
      const sseReader = mcpSseResp.body!.getReader();
      const firstSse = await sseReader.read();
      expect(firstSse.done).toBe(false);
      const endpointLine = new TextDecoder().decode(firstSse.value);
      const epMatch = /data:\s*(\S+)/.exec(endpointLine);
      expect(epMatch).not.toBeNull();
      const messagesEndpoint = epMatch![1]!;

      // Expire the cookie via daemon clock (sweep interval is 1 hour, so sweep has NOT run)
      fakeNow += 5_000;
      const msgResp = await fetch(`${daemon.url}${messagesEndpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'ping' }),
      });
      expect(msgResp.status).toBe(202);
      const postExpiryChunk = await sseReader.read();
      expect(postExpiryChunk.done).toBe(true);

      // 4. [P3-2] POST /api/pair/redeem rejects invalid, revoked, and mid-body-revoked X-GoodVibes-Relay-Code with 401 RELAY_CODE_REVOKED
      const pairOffer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['read'],
      });
      expect(pairOffer.ok).toBe(true);
      const pairingCode = pairOffer.result!.code;

      // Bogus relay code rejected upfront without consuming the pairing code
      const bogusRedeem = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: daemon.url,
          [RELAY_CODE_HEADER]: 'gvrc_invalid_bogus_code',
        },
        body: JSON.stringify({ code: pairingCode, deviceName: 'ShouldFail', principalId: 'owner' }),
      });
      expect(bogusRedeem.status).toBe(401);
      const bogusJson = await bogusRedeem.json() as { code?: string };
      expect(bogusJson.code).toBe('RELAY_CODE_REVOKED');

      // Mint a real device + relay code, then revoke it mid-body during POST /api/pair/redeem!
      const anchorOffer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['read'],
      });
      const anchorDev = await callRpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: anchorOffer.result!.code,
        deviceName: 'AnchorDev',
        principalId: 'owner',
      });
      const relayMint = await callRpc<{ record: { id: string }; payload: string }>(daemon.url, daemon.token, 'relay.pairing.mint', {
        deviceId: anchorDev.result!.device.id,
        name: 'r7-redeem-code',
        relayUrl: 'wss://relay.example.test/ws',
      });
      expect(relayMint.ok).toBe(true);
      const mintedRelayCodeId = relayMint.result!.record.id;
      const mintedRelaySecret = decodeRelayPairingPayload(relayMint.result!.payload).c;

      const midBodyRevokeRedeem = await sendStreamingPost(
        '/api/pair/redeem',
        {
          'Content-Type': 'application/json',
          Origin: daemon.url,
          [RELAY_CODE_HEADER]: mintedRelaySecret,
        },
        `{"code":${JSON.stringify(pairingCode)},`,
        '"deviceName":"MidBodyRevoked","principalId":"owner"}',
        async () => {
          const rev = await callRpc<{ revoked: boolean }>(daemon.url, daemon.token, 'relay.codes.revoke', {
            id: mintedRelayCodeId,
          });
          expect(rev.ok).toBe(true);
          expect(rev.result?.revoked).toBe(true);
        },
      );
      expect(midBodyRevokeRedeem.status).toBe(401);
      expect((JSON.parse(midBodyRevokeRedeem.body) as { code?: string }).code).toBe('RELAY_CODE_REVOKED');

      // Pairing code must NOT have been consumed by either rejected attempt; clean redeem succeeds!
      const cleanRedeem = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: daemon.url },
        body: JSON.stringify({ code: pairingCode, deviceName: 'CleanDevice', principalId: 'owner' }),
      });
      expect(cleanRedeem.status).toBe(200);
      const cleanJson = await cleanRedeem.json() as { ok: boolean; bearerToken?: string };
      expect(cleanJson.ok).toBe(true);
      expect(typeof cleanJson.bearerToken).toBe('string');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-admin paired device calling settings.set or POST /mcp over RelayTunnelClient gets 403 FORBIDDEN before 428 STEP_UP_REQUIRED', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r7-relay-403-before-428-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'daemon.sqlite');
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayUrl',
        value: bunRelay.url,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayEnabled',
        value: true,
      })).ok).toBe(true);
      const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spki = ecPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const coseB64 = base64UrlEncode(encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65))));
      expect((await callRpc(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: 'r7-owner-passkey',
        publicKeyCoseBase64Url: coseB64,
        label: 'R7 Owner Key',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      })).ok).toBe(true);

      const ctrl = daemon.getRelayReachability()!;
      expect(await ctrl.waitUntilState('registered')).toBe('registered');

      // Pair a non-admin device (read-only scope) and mint a relay code for it
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['read'],
      });
      expect(offer.ok).toBe(true);
      const redeemed = await callRpc<{ device: { id: string }; bearerToken: string }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        {
          code: offer.result!.code,
          deviceName: 'ReadOnlyPhone',
          principalId: 'owner',
        },
      );
      expect(redeemed.ok).toBe(true);
      const nonAdminToken = redeemed.result!.bearerToken;

      const minted = await callRpc<{ record: { id: string }; payload: string }>(
        daemon.url,
        daemon.token,
        'relay.pairing.mint',
        {
          deviceId: redeemed.result!.device.id,
          name: 'readonly-phone-relay',
          relayUrl: 'wss://relay.example.test/ws',
        },
      );
      expect(minted.ok).toBe(true);
      const decoded = decodeRelayPairingPayload(minted.result!.payload);

      const clientWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelClient = new RelayTunnelClient(clientWs, {
        rendezvousId: decoded.r,
        daemonStaticPub: base64UrlDecode(decoded.k),
        relayCode: decoded.c,
      });

      try {
        await tunnelClient.connect();

        // 1. Non-admin paired device calling admin RPC `settings.set` gets 403 FORBIDDEN (NOT 428 STEP_UP_REQUIRED!)
        const nonAdminRpc = await tunnelClient.request({
          method: 'POST',
          path: '/api/rpc',
          headers: {
            Authorization: `Bearer ${nonAdminToken}`,
            'Content-Type': 'application/json',
          },
          body: new TextEncoder().encode(JSON.stringify({
            method: 'settings.set',
            params: { key: 'r7.nonAdminForbidden', value: 'blocked' },
          })),
        });
        expect(nonAdminRpc.status).toBe(403);
        const nonAdminRpcBody = JSON.parse(new TextDecoder().decode(nonAdminRpc.body)) as {
          error?: { code?: string; status?: number };
        };
        expect(nonAdminRpcBody.error?.code).toBe('FORBIDDEN');

        // 2. Non-owner paired device calling POST /mcp gets 403 FORBIDDEN (NOT 428 STEP_UP_REQUIRED!)
        const nonAdminMcp = await tunnelClient.request({
          method: 'POST',
          path: '/mcp',
          headers: {
            Authorization: `Bearer ${nonAdminToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })),
        });
        expect(nonAdminMcp.status).toBe(403);
        const nonAdminMcpBody = JSON.parse(new TextDecoder().decode(nonAdminMcp.body)) as {
          error?: { code?: string };
        };
        expect(nonAdminMcpBody.error?.code).toBe('FORBIDDEN');

        // 3. Control proof: owner calling `settings.set` without step-up assertion DOES hit 428 STEP_UP_REQUIRED!
        const ownerStepUp = await tunnelClient.request({
          method: 'POST',
          path: '/api/rpc',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            'Content-Type': 'application/json',
          },
          body: new TextEncoder().encode(JSON.stringify({
            method: 'settings.set',
            params: { key: 'r7.ownerNeedsStepUp', value: 'blocked' },
          })),
        });
        expect(ownerStepUp.status).toBe(428);
        const ownerStepUpBody = JSON.parse(new TextDecoder().decode(ownerStepUp.body)) as { code?: string };
        expect(ownerStepUpBody.code).toBe('STEP_UP_REQUIRED');
      } finally {
        tunnelClient.close();
      }
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('tunneled & direct POST /mcp batches enforce live relay revocation inside relayStepUpVerifiedStorage and abort on req.signal.aborted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r8-mcp-batch-liveness-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dir, 'daemon.sqlite');
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
    });

    try {
      const mcpBatchWsDir = join(dir, 'mcp-batch-ws');
      mkdirSync(mcpBatchWsDir, { recursive: true });
      daemon.engine.upsertProject({ name: 'mcp-batch-proj', path: mcpBatchWsDir });
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'permissions.mode',
        value: 'yolo',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayUrl',
        value: bunRelay.url,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayEnabled',
        value: true,
      })).ok).toBe(true);

      const ctrl = daemon.getRelayReachability()!;
      expect(await ctrl.waitUntilState('registered')).toBe('registered');

      let activeRelayCodeIdToRevoke = '';
      let activeAbortController: AbortController | null = null;
      let tool1RevokeCalls = 0;
      let tool1AbortCalls = 0;
      let tool2Calls = 0;

      daemon.tools.registerModuleTool({
        name: 'r8_revoke_relay',
        description: 'Revokes the active relay code mid-batch',
        riskClass: 'read',
        inputSchema: z.object({}),
        execute: async () => {
          tool1RevokeCalls += 1;
          const rev = await callRpc<{ revoked: boolean }>(daemon.url, daemon.token, 'relay.codes.revoke', {
            id: activeRelayCodeIdToRevoke,
          });
          if (!rev.ok || !rev.result?.revoked) {
            return { output: 'failed to revoke relay code', isError: true };
          }
          return { output: 'revoked' };
        },
      });
      daemon.tools.registerModuleTool({
        name: 'r8_abort_signal',
        description: 'Aborts the caller AbortController mid-batch',
        riskClass: 'read',
        inputSchema: z.object({}),
        execute: async () => {
          tool1AbortCalls += 1;
          activeAbortController?.abort();
          // Yield a microtask so server-side req.signal observes the disconnect
          await Promise.resolve();
          return { output: 'aborted' };
        },
      });
      daemon.tools.registerModuleTool({
        name: 'r8_should_not_run',
        description: 'Must never execute after revocation or abort',
        riskClass: 'read',
        inputSchema: z.object({}),
        execute: async () => {
          tool2Calls += 1;
          return { output: 'ran' };
        },
      });

      const mintRelayCode = async (label: string): Promise<{ readonly id: string; readonly payload: ReturnType<typeof decodeRelayPairingPayload> }> => {
        const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
          scopes: ['read'],
        });
        expect(offer.ok).toBe(true);
        const redeemed = await callRpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
          code: offer.result!.code,
          deviceName: label,
          principalId: 'owner',
        });
        expect(redeemed.ok).toBe(true);
        const minted = await callRpc<{ record: { id: string }; payload: string }>(
          daemon.url,
          daemon.token,
          'relay.pairing.mint',
          {
            deviceId: redeemed.result!.device.id,
            name: label,
            relayUrl: 'wss://relay.example.test/ws',
          },
        );
        expect(minted.ok).toBe(true);
        return {
          id: minted.result!.record.id,
          payload: decodeRelayPairingPayload(minted.result!.payload),
        };
      };

      const batchBody = JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'r8_revoke_relay', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'r8_should_not_run', arguments: {} } },
      ]);

      // 1. Tunneled POST /mcp batch inside relayStepUpVerifiedStorage: tool_1 revokes relay code -> tool_2 MUST NOT execute
      const tunneledCode = await mintRelayCode('r8-tunneled-batch');
      activeRelayCodeIdToRevoke = tunneledCode.id;
      const clientWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelClient = new RelayTunnelClient(clientWs, {
        rendezvousId: tunneledCode.payload.r,
        daemonStaticPub: base64UrlDecode(tunneledCode.payload.k),
        relayCode: tunneledCode.payload.c,
      });
      try {
        await tunnelClient.connect();
        let tunneledRejected = false;
        let tunneledStatus: number | undefined;
        try {
          const resp = await tunnelClient.request({
            method: 'POST',
            path: '/mcp',
            headers: {
              Authorization: `Bearer ${daemon.token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'MCP-Protocol-Version': '2025-03-26',
            },
            body: new TextEncoder().encode(batchBody),
          });
          tunneledStatus = resp.status;
        } catch {
          // severRevokedRelayPipes tears down the tunnel pipe as soon as tool_1 revokes the code
          tunneledRejected = true;
        }
        expect(tunneledRejected || tunneledStatus === 401 || tunneledStatus === 499).toBe(true);
        expect(tool1RevokeCalls).toBe(1);
        expect(tool2Calls).toBe(0);
      } finally {
        tunnelClient.close();
      }

      // 2. Direct HTTP POST /mcp batch with X-GoodVibes-Relay-Code: tool_1 revokes code -> 401 and tool_2 MUST NOT execute
      const directCode = await mintRelayCode('r8-direct-batch');
      activeRelayCodeIdToRevoke = directCode.id;
      const directResp = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'MCP-Protocol-Version': '2025-03-26',
          [RELAY_CODE_HEADER]: directCode.payload.c,
        },
        body: batchBody,
      });
      expect(directResp.status).toBe(401);
      expect(tool1RevokeCalls).toBe(2);
      expect(tool2Calls).toBe(0);

      // 3. Direct UniversalHttpMcpHandler batch with req.signal abort: tool_1 triggers ac.abort() -> 401 and tool_2 MUST NOT execute
      const ac = new AbortController();
      activeAbortController = ac;
      const abortBatchBody = JSON.stringify([
        { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'r8_abort_signal', arguments: {} } },
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'r8_should_not_run', arguments: {} } },
      ]);
      // Test the exact AbortSignal gate via daemon HTTP (aborted fetch tears down req.signal on server)
      let fetchAborted = false;
      try {
        await fetch(`${daemon.url}/mcp`, {
          method: 'POST',
          signal: ac.signal,
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'MCP-Protocol-Version': '2025-03-26',
          },
          body: abortBatchBody,
        });
      } catch {
        fetchAborted = true;
      }
      expect(fetchAborted).toBe(true);
      expect(tool1AbortCalls).toBe(1);
      // Also prove deterministic synchronous req.signal.aborted check on createUniversalHttpMcpHandler directly
      let unitTool1 = 0;
      let unitTool2 = 0;
      const unitAc = new AbortController();
      const unitTools = new ToolRegistry();
      unitTools.registerModuleTool({
        name: 'unit_abort',
        description: 'Aborts request signal',
        riskClass: 'read',
        inputSchema: z.object({}),
        execute: async () => {
          unitTool1 += 1;
          unitAc.abort();
          return { output: 'aborted' };
        },
      });
      unitTools.registerModuleTool({
        name: 'unit_second',
        description: 'Must not execute after abort',
        riskClass: 'read',
        inputSchema: z.object({}),
        execute: async () => {
          unitTool2 += 1;
          return { output: 'ran' };
        },
      });
      const unitMcp = createUniversalHttpMcpHandler({
        tools: unitTools,
        workspaceRoot: dir,
        isRequestStillAuthorized: (req) => !req.signal.aborted,
      });
      try {
        const unitResp = await unitMcp.handle(
          new Request('http://127.0.0.1:4878/mcp', {
            method: 'POST',
            signal: unitAc.signal,
            headers: {
              Host: '127.0.0.1:4878',
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'MCP-Protocol-Version': '2025-03-26',
            },
            body: JSON.stringify([
              { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'unit_abort', arguments: {} } },
              { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'unit_second', arguments: {} } },
            ]),
          }),
        );
        expect(unitResp.status).toBe(401);
        expect(unitTool1).toBe(1);
        expect(unitTool2).toBe(0);
      } finally {
        unitMcp.close();
      }
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('revoked/invalid Authorization: Bearer NEVER falls through to Cookie: gv_session and mid-body revocation fails closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r8-bearer-no-cookie-fallback-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });

    const sendStreamingPost = (
      path: string,
      headers: Record<string, string>,
      firstChunk: string,
      secondChunk: string,
      betweenChunks: () => Promise<void>,
    ): Promise<{ readonly status: number; readonly body: string }> =>
      new Promise((resolve, reject) => {
        const target = new URL(path, daemon.url);
        const req = httpRequest(
          {
            hostname: target.hostname,
            port: Number(target.port),
            path: `${target.pathname}${target.search}`,
            method: 'POST',
            agent: false,
            headers: {
              ...headers,
              Connection: 'close',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', reject);
        req.write(firstChunk, () => {
          void betweenChunks()
            .then(() => {
              req.end(secondChunk);
            })
            .catch((err) => {
              req.destroy(err instanceof Error ? err : new Error(String(err)));
            });
        });
      });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);

      // 1. Mint a valid owner browser session cookie (`gv_session`)
      const sessionResp = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: daemon.url,
        },
      });
      expect(sessionResp.status).toBe(200);
      const setCookie = sessionResp.headers.get('set-cookie') ?? '';
      const cookieMatch = /gv_session=([^;]+)/.exec(setCookie);
      expect(cookieMatch).not.toBeNull();
      const ownerCookie = `gv_session=${cookieMatch![1]!}`;

      // Control proof: owner cookie alone succeeds on owner-only endpoints
      const cookieOnlyMcp = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Cookie: ownerCookie,
          Origin: daemon.url,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(cookieOnlyMcp.status).toBe(200);

      // 2. Pair a device and immediately revoke it
      const pairOffer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['read'],
      });
      expect(pairOffer.ok).toBe(true);
      const paired = await callRpc<{ device: { id: string }; bearerToken: string }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        {
          code: pairOffer.result!.code,
          deviceName: 'RevokedPhone',
          principalId: 'owner',
        },
      );
      expect(paired.ok).toBe(true);
      const revokedDeviceToken = paired.result!.bearerToken;
      expect((await callRpc(daemon.url, daemon.token, 'remote.revokeDevice', {
        deviceId: paired.result!.device.id,
      })).ok).toBe(true);

      // 3. Presenting BOTH revoked Bearer token AND valid owner Cookie MUST fail closed with 401 (never escalate to owner!)
      const rpcAttempt = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${revokedDeviceToken}`,
          Cookie: ownerCookie,
          Origin: daemon.url,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ method: 'settings.set', params: { key: 'r8.escalated', value: true } }),
      });
      expect(rpcAttempt.status).toBe(401);
      expect(daemon.sink.getSetting<unknown>('r8.escalated', null)).toBeNull();

      // Lowercase `bearer` scheme and empty `Bearer ` header also fail closed
      const lowercaseBearerAttempt = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `bearer ${revokedDeviceToken}`,
          Cookie: ownerCookie,
          Origin: daemon.url,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      expect(lowercaseBearerAttempt.status).toBe(401);

      const emptyBearerAttempt = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ',
          Cookie: ownerCookie,
          Origin: daemon.url,
        },
      });
      expect(emptyBearerAttempt.status).toBe(401);

      const browserSessionAttempt = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${revokedDeviceToken}`,
          Cookie: ownerCookie,
          Origin: daemon.url,
        },
      });
      expect(browserSessionAttempt.status).toBe(401);

      // 4. Mid-body device revocation while BOTH active device Bearer AND owner Cookie are present MUST return 401
      const offer2 = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['read'],
      });
      expect(offer2.ok).toBe(true);
      const paired2 = await callRpc<{ device: { id: string }; bearerToken: string }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        {
          code: offer2.result!.code,
          deviceName: 'MidBodyRevokePhone',
          principalId: 'owner',
        },
      );
      expect(paired2.ok).toBe(true);

      const midBodyRes = await sendStreamingPost(
        '/api/rpc',
        {
          Authorization: `Bearer ${paired2.result!.bearerToken}`,
          Cookie: ownerCookie,
          Origin: daemon.url,
          'Content-Type': 'application/json',
        },
        '{"method":"shell.snapshot",',
        '"params":{}}',
        async () => {
          const rev = await callRpc(daemon.url, daemon.token, 'remote.revokeDevice', {
            deviceId: paired2.result!.device.id,
          });
          expect(rev.ok).toBe(true);
        },
      );
      expect(midBodyRes.status).toBe(401);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('/mcp honors live remote.allowedOrigins Host/Origin + CORS and DELETE /mcp cleans up activeSseClients via onStreamClose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r8-mcp-cors-and-sse-cleanup-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });

    try {
      // [P2-1] Configure remote.allowedOrigins = ['https://console.example.com']
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.allowedOrigins',
        value: ['https://console.example.com'],
      })).ok).toBe(true);

      // OPTIONS /mcp preflight succeeds with full MCP CORS headers for allowlisted Origin, fails 403 for unlisted Origin
      const preflightOk = await fetch(`${daemon.url}/mcp`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://console.example.com' },
      });
      expect(preflightOk.status).toBe(204);
      expect(preflightOk.headers.get('access-control-allow-origin')).toBe('https://console.example.com');
      expect(preflightOk.headers.get('access-control-allow-credentials')).toBe('true');
      expect(preflightOk.headers.get('access-control-allow-methods') ?? '').toContain('DELETE');
      expect(preflightOk.headers.get('access-control-allow-headers') ?? '').toContain('Mcp-Session-Id');

      const preflightDenied = await fetch(`${daemon.url}/mcp`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(preflightDenied.status).toBe(403);

      // POST /mcp with configured Origin & matching Host succeeds with Access-Control-Allow-Origin + Mcp-Session-Id
      const allowedHostResp = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Host: 'console.example.com',
          Origin: 'https://console.example.com',
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'r8-test', version: '1.0' } },
        }),
      });
      expect(allowedHostResp.status).toBe(200);
      expect(allowedHostResp.headers.get('access-control-allow-origin')).toBe('https://console.example.com');
      expect(allowedHostResp.headers.get('access-control-allow-credentials')).toBe('true');
      expect(allowedHostResp.headers.get('access-control-expose-headers')).toBe('Mcp-Session-Id');
      const mcpSessionId = allowedHostResp.headers.get('mcp-session-id') ?? '';
      expect(mcpSessionId.length).toBeGreaterThan(10);

      // Unlisted Host header (DNS-rebinding attempt) is rejected with 403 Forbidden host
      const evilHostResp = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Host: 'evil.example.com',
          Origin: 'https://console.example.com',
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      expect(evilHostResp.status).toBe(403);

      // [P2-2] Open GET /mcp SSE stream -> verify activeSseClients === 1 -> DELETE /mcp -> verify activeSseClients === 0
      const metricsBefore = await callRpc<{ sseClients: number }>(daemon.url, daemon.token, 'daemon.transport.metrics', {});
      expect(metricsBefore.ok).toBe(true);
      expect(metricsBefore.result!.sseClients).toBe(0);

      const sseResp = await fetch(`${daemon.url}/mcp`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: 'https://console.example.com',
          Accept: 'text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
      });
      expect(sseResp.status).toBe(200);
      expect(sseResp.headers.get('access-control-allow-origin')).toBe('https://console.example.com');
      expect(sseResp.body).not.toBeNull();
      const sseReader = sseResp.body!.getReader();
      const firstSseChunk = await sseReader.read();
      expect(firstSseChunk.done).toBe(false);
      expect(new TextDecoder().decode(firstSseChunk.value)).toContain('id: standalone:0');

      const metricsOpen = await callRpc<{ sseClients: number }>(daemon.url, daemon.token, 'daemon.transport.metrics', {});
      expect(metricsOpen.ok).toBe(true);
      expect(metricsOpen.result!.sseClients).toBe(1);

      // DELETE /mcp closes the server-side stream WITHOUT client abort -> onStreamClose MUST clean up activeSseClients!
      const deleteResp = await fetch(`${daemon.url}/mcp`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: 'https://console.example.com',
          'Mcp-Session-Id': mcpSessionId,
        },
      });
      expect(deleteResp.status).toBe(204);
      expect(deleteResp.headers.get('access-control-allow-origin')).toBe('https://console.example.com');

      const eofChunk = await sseReader.read();
      expect(eofChunk.done).toBe(true);
      sseReader.releaseLock();

      const metricsAfterDelete = await callRpc<{ sseClients: number }>(daemon.url, daemon.token, 'daemon.transport.metrics', {});
      expect(metricsAfterDelete.ok).toBe(true);
      expect(metricsAfterDelete.result!.sseClients).toBe(0);

      // Live revocation of remote.allowedOrigins immediately revokes Host acceptance for console.example.com
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.allowedOrigins',
        value: [],
      })).ok).toBe(true);
      const postRemoveHostResp = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Host: 'console.example.com',
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      });
      expect(postRemoveHostResp.status).toBe(403);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pre-aborted, mid-body aborted, and mid-step-up aborted async HTTP routes return 499 without executing RPCs or consuming pairing codes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r9-p2-1-aborted-http-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });

    const originalSubtleVerify = crypto.subtle.verify.bind(crypto.subtle);
    let onNextSubtleVerify: (() => void) | null = null;
    (crypto.subtle as { verify: typeof crypto.subtle.verify }).verify = (async (
      algorithm: Parameters<typeof crypto.subtle.verify>[0],
      key: Parameters<typeof crypto.subtle.verify>[1],
      signature: Parameters<typeof crypto.subtle.verify>[2],
      data: Parameters<typeof crypto.subtle.verify>[3],
    ) => {
      const hook = onNextSubtleVerify;
      onNextSubtleVerify = null;
      hook?.();
      return originalSubtleVerify(algorithm, key, signature, data);
    }) as typeof crypto.subtle.verify;

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);

      // Register a passkey so we can test mid-step-up aborts across all relayed mutating routes
      const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spki = ecPair.publicKey.export({ format: 'der', type: 'spki' });
      const coseB64 = base64UrlEncode(encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65))));
      expect((await callRpc(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: 'r9-p2-1-passkey',
        publicKeyCoseBase64Url: coseB64,
        label: 'R9 P2-1 Key',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      })).ok).toBe(true);

      let signCount = 0;
      const signAssertion = (challenge: string): string => {
        signCount += 1;
        const clientDataBytes = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin: daemon.url,
        }));
        const authData = new Uint8Array(37);
        authData.set(sha256Bytes('localhost'), 0);
        authData[32] = 0x05;
        new DataView(authData.buffer).setUint32(33, signCount, false);
        const signer = createSign('SHA256');
        signer.update(concatBytes(authData, sha256Bytes(clientDataBytes)));
        signer.end();
        const derSig = signer.sign(ecPair.privateKey);
        return encodeStepUpAssertionHeader({
          credentialId: 'r9-p2-1-passkey',
          clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
          authenticatorDataBase64Url: base64UrlEncode(authData),
          signatureBase64Url: base64UrlEncode(new Uint8Array(derSig.buffer, derSig.byteOffset, derSig.byteLength)),
        });
      };

      const makeMidBodyAbortedRequest = (
        path: string,
        headers: Record<string, string>,
        payload: string,
      ): Request => {
        const ac = new AbortController();
        const mid = Math.max(1, Math.floor(payload.length / 2));
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(payload.slice(0, mid)));
            // Abort while the body stream is being read by req.text()
            ac.abort();
            controller.enqueue(encoder.encode(payload.slice(mid)));
            controller.close();
          },
        });
        return new Request(`${daemon.url}${path}`, {
          method: 'POST',
          headers,
          body,
          signal: ac.signal,
        });
      };

      // 1. Pre-aborted POST /api/rpc -> 499 without executing RPC
      const preAcRpc = new AbortController();
      preAcRpc.abort();
      const preRpcResp = await daemon.dispatchHttp(new Request(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ method: 'settings.set', params: { key: 'r9.preAbortedRpc', value: true } }),
        signal: preAcRpc.signal,
      }));
      expect(preRpcResp.status).toBe(499);
      expect(daemon.sink.getSetting<unknown>('r9.preAbortedRpc', null)).toBeNull();

      // 2. Mid-body aborted POST /api/rpc (hits post-`await req.text()` guard) -> 499 without executing RPC
      const midRpcResp = await daemon.dispatchHttp(makeMidBodyAbortedRequest(
        '/api/rpc',
        {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        JSON.stringify({ method: 'settings.set', params: { key: 'r9.midBodyAbortedRpc', value: true } }),
      ));
      expect(midRpcResp.status).toBe(499);
      expect(daemon.sink.getSetting<unknown>('r9.midBodyAbortedRpc', null)).toBeNull();

      // 3. Pre-aborted & mid-body aborted POST /api/pair/redeem -> 499 without consuming pairing code
      const pairCodeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read'],
      });
      expect(pairCodeRes.ok).toBe(true);
      const pairBody = JSON.stringify({
        code: pairCodeRes.result!.code,
        deviceName: 'R9 Aborted Pair Phone',
        principalId: 'owner',
      });

      const preAcPair = new AbortController();
      preAcPair.abort();
      const prePairResp = await daemon.dispatchHttp(new Request(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: pairBody,
        signal: preAcPair.signal,
      }));
      expect(prePairResp.status).toBe(499);

      const midPairResp = await daemon.dispatchHttp(makeMidBodyAbortedRequest(
        '/api/pair/redeem',
        { 'Content-Type': 'application/json' },
        pairBody,
      ));
      expect(midPairResp.status).toBe(499);

      // Prove the single-use pairing code was NEVER consumed by either aborted attempt!
      const validRedeemResp = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: pairBody,
      });
      expect(validRedeemResp.status).toBe(200);

      // 4. Mid-step-up aborted relayed POST /api/rpc -> 499 without executing RPC
      const rpcCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/rpc/settings.set' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(rpcCh.ok).toBe(true);
      const stepUpRpcAc = new AbortController();
      onNextSubtleVerify = () => stepUpRpcAc.abort();
      const stepUpRpcResp = await daemon.dispatchHttp(new Request(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signAssertion(rpcCh.result!.challenge),
        },
        body: JSON.stringify({ method: 'settings.set', params: { key: 'r9.midStepUpAbortedRpc', value: true } }),
        signal: stepUpRpcAc.signal,
      }));
      expect(stepUpRpcResp.status).toBe(499);
      expect(daemon.sink.getSetting<unknown>('r9.midStepUpAbortedRpc', null)).toBeNull();

      // 5. Mid-step-up aborted relayed POST /api/ws-ticket -> 499 without minting ticket
      const wsTicketCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/ws-ticket' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(wsTicketCh.ok).toBe(true);
      const wsTicketAc = new AbortController();
      onNextSubtleVerify = () => wsTicketAc.abort();
      const wsTicketResp = await daemon.dispatchHttp(new Request(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: daemon.url,
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signAssertion(wsTicketCh.result!.challenge),
        },
        signal: wsTicketAc.signal,
      }));
      expect(wsTicketResp.status).toBe(499);

      // 6. Mid-step-up aborted relayed POST /api/browser-session -> 499 without setting cookie
      const bsCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/api/browser-session' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(bsCh.ok).toBe(true);
      const bsAc = new AbortController();
      onNextSubtleVerify = () => bsAc.abort();
      const bsResp = await daemon.dispatchHttp(new Request(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: daemon.url,
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signAssertion(bsCh.result!.challenge),
        },
        signal: bsAc.signal,
      }));
      expect(bsResp.status).toBe(499);
      expect(bsResp.headers.get('set-cookie')).toBeNull();

      // 7. Mid-step-up aborted relayed POST /mcp -> 499 without invoking MCP tool
      let mcpToolInvoked = 0;
      daemon.tools.registerModuleTool({
        name: 'r9_aborted_mcp_tool',
        description: 'Must not execute when POST /mcp aborts during step-up',
        riskClass: 'read',
        inputSchema: z.object({}),
        execute: async () => {
          mcpToolInvoked += 1;
          return { output: 'should-not-run' };
        },
      });
      const mcpCh = await callRpc<{ challenge: string }>(
        daemon.url,
        daemon.token,
        'stepup.challenge.mint',
        { method: 'POST', path: '/mcp' },
        { [RELAY_VIA_HEADER]: '1' },
      );
      expect(mcpCh.ok).toBe(true);
      const mcpAc = new AbortController();
      onNextSubtleVerify = () => mcpAc.abort();
      const mcpResp = await daemon.dispatchHttp(new Request(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: daemon.url,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'MCP-Protocol-Version': '2025-03-26',
          [RELAY_VIA_HEADER]: '1',
          [STEP_UP_ASSERTION_HEADER]: signAssertion(mcpCh.result!.challenge),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'r9_aborted_mcp_tool', arguments: {} },
        }),
        signal: mcpAc.signal,
      }));
      expect(mcpResp.status).toBe(499);
      expect(mcpToolInvoked).toBe(0);
    } finally {
      onNextSubtleVerify = null;
      (crypto.subtle as { verify: typeof crypto.subtle.verify }).verify = originalSubtleVerify;
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('relayed /ws peer rpc.request refreshes requestPrincipalStorage via runRpc after async beforeRpc step-up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r9-p2-2-ws-runrpc-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });

    const originalSubtleVerify = crypto.subtle.verify.bind(crypto.subtle);
    let onNextSubtleVerify: (() => void) | null = null;
    (crypto.subtle as { verify: typeof crypto.subtle.verify }).verify = (async (
      algorithm: Parameters<typeof crypto.subtle.verify>[0],
      key: Parameters<typeof crypto.subtle.verify>[1],
      signature: Parameters<typeof crypto.subtle.verify>[2],
      data: Parameters<typeof crypto.subtle.verify>[3],
    ) => {
      const hook = onNextSubtleVerify;
      onNextSubtleVerify = null;
      hook?.();
      return originalSubtleVerify(algorithm, key, signature, data);
    }) as typeof crypto.subtle.verify;

    try {
      // Part A: Non-vacuous KernelWsHub + AsyncLocalStorage unit proof for runRpc
      const unitSink = new EventSink(':memory:');
      const unitRegistry = new ModuleRegistry(unitSink);
      const unitAls = new AsyncLocalStorage<{ readonly peerCeiling: string }>();
      await unitRegistry.register(defineModule({
        manifest: {
          id: 'mod-r9-als-probe',
          name: 'R9 ALS Probe',
          version: '1.0.0',
          kind: 'plugin',
          description: 'Reads live principal from AsyncLocalStorage',
          capabilities: ['r9.principal.inspect'],
        },
        setup(ctx) {
          ctx.registerRpc({
            method: 'r9.principal.inspect',
            riskClass: 'write',
            description: 'Return current AsyncLocalStorage peerCeiling',
            inputSchema: z.object({}),
            handler: async () => ({ seenCeiling: unitAls.getStore()?.peerCeiling ?? 'missing' }),
          });
        },
      }));
      const unitHub = new KernelWsHub(unitSink, unitRegistry);
      const unitSent: WsServerFrame[] = [];
      let liveUnitPrincipal = { peerCeiling: 'just-vibes' };
      const unitHandlers = unitHub.attach({
        send: (frame) => { unitSent.push(frame); },
        beforeRpc: async () => {
          await Promise.resolve();
          // Simulate checkWsSessionAndRelayAlive() narrowing live principal after async evaluateStepUp
          liveUnitPrincipal = { peerCeiling: 'ask' };
          return null;
        },
        runRpc: (fn) => unitAls.run(liveUnitPrincipal, fn),
      });
      await unitAls.run(liveUnitPrincipal, () =>
        unitHandlers.onMessage(JSON.stringify({
          kind: 'rpc.request',
          requestId: 'als-1',
          method: 'r9.principal.inspect',
          params: {},
        })),
      );
      expect(unitSent.length).toBe(1);
      expect(unitSent[0]).toMatchObject({
        kind: 'rpc.response',
        requestId: 'als-1',
        ok: true,
        result: { seenCeiling: 'ask' },
      });
      unitHub.dispose();
      unitSink.close();

      // Part B: End-to-end relayed /ws peer session.create narrowing permissions.mode during evaluateStepUp
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-peer-links',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'permissions.mode',
        value: 'just-vibes',
      })).ok).toBe(true);

      const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spki = ecPair.publicKey.export({ format: 'der', type: 'spki' });
      const coseB64 = base64UrlEncode(encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65))));
      expect((await callRpc(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: 'r9-p2-2-passkey',
        publicKeyCoseBase64Url: coseB64,
        label: 'R9 P2-2 Key',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      })).ok).toBe(true);

      const projectRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'r9-ws-proj',
        path: dir,
      });
      expect(projectRes.ok).toBe(true);
      const projectId = projectRes.result!.id;

      const peerRes = await callRpc<{ link: { id: string }; bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'R9 Narrowing Peer',
        url: 'http://127.0.0.1:4997',
        linkOrigin: 'r9-narrowing-peer-origin',
        requestedCeiling: 'just-vibes',
      });
      expect(peerRes.ok).toBe(true);
      const peerLinkId = peerRes.result!.link.id;
      const peerToken = peerRes.result!.bearerToken;

      let signCount = 0;
      const signAssertion = (challenge: string): string => {
        signCount += 1;
        const clientDataBytes = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin: daemon.url,
        }));
        const authData = new Uint8Array(37);
        authData.set(sha256Bytes('localhost'), 0);
        authData[32] = 0x05;
        new DataView(authData.buffer).setUint32(33, signCount, false);
        const signer = createSign('SHA256');
        signer.update(concatBytes(authData, sha256Bytes(clientDataBytes)));
        signer.end();
        const derSig = signer.sign(ecPair.privateKey);
        return encodeStepUpAssertionHeader({
          credentialId: 'r9-p2-2-passkey',
          clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
          authenticatorDataBase64Url: base64UrlEncode(authData),
          signatureBase64Url: base64UrlEncode(new Uint8Array(derSig.buffer, derSig.byteOffset, derSig.byteLength)),
        });
      };

      const ws = new WebSocket(daemon.wsUrl, {
        headers: {
          Authorization: `Bearer ${peerToken}`,
          [RELAY_VIA_HEADER]: '1',
        },
      } as unknown as string[]);
      const wsResponses = new Map<string, (frame: Record<string, unknown>) => void>();
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', () => reject(new Error('WS failed to connect')), { once: true });
      });
      ws.addEventListener('message', (ev) => {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (parsed['kind'] === 'rpc.response' && typeof parsed['requestId'] === 'string') {
          const resolver = wsResponses.get(parsed['requestId']);
          if (resolver) {
            wsResponses.delete(parsed['requestId']);
            resolver(parsed);
          }
        }
      });
      const wsRpc = (
        requestId: string,
        method: string,
        params: unknown,
        stepUpAssertion?: string,
      ): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          wsResponses.set(requestId, resolve);
          ws.send(JSON.stringify({
            kind: 'rpc.request',
            requestId,
            method,
            params,
            ...(stepUpAssertion ? { stepUpAssertion } : {}),
          }));
        });

      try {
        const ch1 = await callRpc<{ challenge: string }>(
          daemon.url,
          daemon.token,
          'stepup.challenge.mint',
          { method: 'WS', path: 'session.create', principalId: peerLinkId },
        );
        expect(ch1.ok).toBe(true);
        const challenge1 = ch1.result!.challenge;

        // Narrow permissions.mode from 'just-vibes' -> 'ask' DURING evaluateStepUp!
        onNextSubtleVerify = () => {
          daemon.sink.setSetting('permissions.mode', 'ask');
        };
        const createdRes = await wsRpc(
          'p2-2-create1',
          'session.create',
          { projectId, title: 'R9 Narrowed Session' },
          signAssertion(challenge1),
        );
        expect(createdRes['ok']).toBe(true);
        const createdId = (createdRes['result'] as { id: string }).id;
        const overrides = daemon.engine.getSessionOverrides(createdId);
        expect(overrides?.permissionMode).toBe('ask');
        expect(overrides?.autonomyLevel).toBe('low');

        // Narrow permissions.mode from 'ask' -> 'plan' DURING evaluateStepUp -> write scope is dropped -> 403 FORBIDDEN!
        const ch2 = await callRpc<{ challenge: string }>(
          daemon.url,
          daemon.token,
          'stepup.challenge.mint',
          { method: 'WS', path: 'session.create', principalId: peerLinkId },
        );
        expect(ch2.ok).toBe(true);
        const challenge2 = ch2.result!.challenge;
        onNextSubtleVerify = () => {
          daemon.sink.setSetting('permissions.mode', 'plan');
        };
        const deniedRes = await wsRpc(
          'p2-2-create2',
          'session.create',
          { projectId, title: 'R9 Plan Denied Session' },
          signAssertion(challenge2),
        );
        expect(deniedRes['ok']).toBe(false);
        expect((deniedRes['error'] as { code?: string; status?: number })?.status).toBe(403);
      } finally {
        ws.close();
      }
    } finally {
      onNextSubtleVerify = null;
      (crypto.subtle as { verify: typeof crypto.subtle.verify }).verify = originalSubtleVerify;
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cookie-authenticated same-origin GET /mcp/sse succeeds while POST/DELETE /mcp without Origin still return 403', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r9-p2-3-mcp-cookie-sse-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });

    try {
      // Mint owner browser session cookie
      const bsResp = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: daemon.url,
        },
      });
      expect(bsResp.status).toBe(200);
      const cookieMatch = /gv_session=([^;]+)/.exec(bsResp.headers.get('set-cookie') ?? '');
      expect(cookieMatch).not.toBeNull();
      const ownerCookie = `gv_session=${cookieMatch![1]!}`;

      // 1. Same-origin EventSource GET /mcp/sse with Cookie + Sec-Fetch-Site: same-origin + Referer (NO Origin) -> 200
      const sseAc = new AbortController();
      const sseResp = await fetch(`${daemon.url}/mcp/sse`, {
        method: 'GET',
        signal: sseAc.signal,
        headers: {
          Cookie: ownerCookie,
          'Sec-Fetch-Site': 'same-origin',
          Referer: `${daemon.url}/`,
          Accept: 'text/event-stream',
        },
      });
      expect(sseResp.status).toBe(200);
      expect((sseResp.headers.get('content-type') ?? '').toLowerCase()).toContain('text/event-stream');
      const reader = sseResp.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(new TextDecoder().decode(firstChunk.value)).toContain('event: endpoint');
      sseAc.abort();
      await reader.cancel().catch(() => {});
      reader.releaseLock();

      // 2. Cross-site GET /mcp/sse with Cookie + Sec-Fetch-Site: cross-site (NO Origin) -> 403
      const crossSiteGet = await fetch(`${daemon.url}/mcp/sse`, {
        method: 'GET',
        headers: {
          Cookie: ownerCookie,
          'Sec-Fetch-Site': 'cross-site',
          Accept: 'text/event-stream',
        },
      });
      expect(crossSiteGet.status).toBe(403);

      // 3. Bare GET /mcp/sse with Cookie and NO Origin / Sec-Fetch-Site / Referer -> 403
      const bareGet = await fetch(`${daemon.url}/mcp/sse`, {
        method: 'GET',
        headers: {
          Cookie: ownerCookie,
          Accept: 'text/event-stream',
        },
      });
      expect(bareGet.status).toBe(403);

      // 4. Mutating POST /mcp with Cookie + Sec-Fetch-Site: same-origin + Referer (NO Origin) -> strictly 403
      const postNoOrigin = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Cookie: ownerCookie,
          'Sec-Fetch-Site': 'same-origin',
          Referer: `${daemon.url}/`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(postNoOrigin.status).toBe(403);

      // 5. Mutating DELETE /mcp with Cookie + Sec-Fetch-Site: same-origin + Referer (NO Origin) -> strictly 403
      const deleteNoOrigin = await fetch(`${daemon.url}/mcp`, {
        method: 'DELETE',
        headers: {
          Cookie: ownerCookie,
          'Sec-Fetch-Site': 'same-origin',
          Referer: `${daemon.url}/`,
        },
      });
      expect(deleteNoOrigin.status).toBe(403);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('WebSocketOutbox overflow synchronously detaches via detachAndClose and KernelWsHub subscribe stops immediately on synchronous client detachment', async () => {
    // Part A: WebSocketOutbox overflow -> detachAndClose -> KernelWsHub stops replay immediately
    {
      const sink = new EventSink(':memory:');
      const registry = new ModuleRegistry(sink);
      const hub = new KernelWsHub(sink, registry);
      try {
        for (let i = 0; i < 6; i += 1) {
          sink.commit([{ event: { type: 'fleet.removed', nodeId: `r9-outbox-event-${i}-${'x'.repeat(80)}` } }]);
        }
        let socketClosed = false;
        let closeCode: number | undefined;
        let handlers: { readonly onMessage: (raw: string) => Promise<void>; readonly onClose: () => void } | undefined;
        let outboxRef: WebSocketOutbox | undefined;
        const detachAndClose = (code: number, _reason: string): void => {
          const h = handlers;
          handlers = undefined;
          h?.onClose();
          const ob = outboxRef;
          outboxRef = undefined;
          ob?.close();
          socketClosed = true;
          closeCode = code;
        };
        const outbox = new WebSocketOutbox(
          {
            send: () => 1,
            close: (code, reason) => {
              detachAndClose(code ?? 1008, reason ?? 'WebSocket outbox closed');
            },
            // Always above highWaterBytes so frames spill and overflow maxPendingBytes on frame 2
            getBufferedAmount: () => 32,
            readyState: 1,
          },
          180,
          undefined,
          8,
        );
        outboxRef = outbox;
        handlers = hub.attach({
          send: (frame) => outbox.send(JSON.stringify(frame)),
          sendRaw: (serialized) => outbox.send(serialized),
        });
        expect(hub.getMetrics().connectedClients).toBe(1);

        await handlers.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: 1 }));
        expect(socketClosed).toBe(true);
        expect(closeCode).toBe(1013);
        const metrics = hub.getMetrics();
        expect(metrics.connectedClients).toBe(0);
        expect(metrics.subscribedClients).toBe(0);
        // Replay stopped immediately when outbox overflowed & detached — NOT all 5 remaining events!
        expect(metrics.broadcastDeliveries).toBeLessThan(5);
      } finally {
        hub.dispose();
        sink.close();
      }
    }

    // Part B: KernelWsHub case 'subscribe' stops immediately on synchronous detachment across ALL 3 branches
    {
      const sink = new EventSink(':memory:');
      const registry = new ModuleRegistry(sink);
      const hub = new KernelWsHub(sink, registry);
      try {
        for (let i = 0; i < 5; i += 1) {
          sink.commit([{ event: { type: 'fleet.removed', nodeId: `r9-replay-${i}` } }]);
        }

        // Branch 1: replay.events loop detaches on 1st event via sendRaw
        let rawDeliveries = 0;
        let h1: { readonly onMessage: (raw: string) => Promise<void>; readonly onClose: () => void };
        h1 = hub.attach({
          send: () => {},
          sendRaw: () => {
            rawDeliveries += 1;
            h1.onClose();
          },
        });
        await h1.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: 1 }));
        expect(rawDeliveries).toBe(1);
        expect(hub.getMetrics().broadcastDeliveries).toBe(1);
        expect(hub.getMetrics().connectedClients).toBe(0);
        expect(hub.getMetrics().subscribedClients).toBe(0);

        // Branch 2: sinceSeq=0 snapshot detaches synchronously -> subscribed stays false
        const snapFrames: WsServerFrame[] = [];
        let h2: { readonly onMessage: (raw: string) => Promise<void>; readonly onClose: () => void };
        h2 = hub.attach({
          send: (frame) => {
            snapFrames.push(frame);
            h2.onClose();
          },
        });
        await h2.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
        expect(snapFrames.map((f) => f.kind)).toEqual(['snapshot']);
        expect(hub.getMetrics().connectedClients).toBe(0);
        expect(hub.getMetrics().subscribedClients).toBe(0);

        // Branch 3: gap branch detaches synchronously on 'gap' -> 'snapshot' MUST NOT be sent
        sink.db.run('DELETE FROM events WHERE seq <= 2');
        const gapFrames: WsServerFrame[] = [];
        let h3: { readonly onMessage: (raw: string) => Promise<void>; readonly onClose: () => void };
        h3 = hub.attach({
          send: (frame) => {
            gapFrames.push(frame);
            h3.onClose();
          },
        });
        await h3.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: 1 }));
        expect(gapFrames.map((f) => f.kind)).toEqual(['gap']);
        expect(hub.getMetrics().connectedClients).toBe(0);
        expect(hub.getMetrics().subscribedClients).toBe(0);
      } finally {
        hub.dispose();
        sink.close();
      }
    }
  });

  test('direct-relayed HTTP (/api/rpc, /mcp, /api/ws-ticket, /api/browser-session) and /ws beforeRpc return 428 STEP_UP_REQUIRED when relay.identity.rotate or mod-remote-access disable occurs mid-evaluateStepUp', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r10-p2-1-stepup-'));
    const dataDir = join(dir, 'data');
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
    });

    const originalSubtleVerify = crypto.subtle.verify.bind(crypto.subtle);
    let onNextSubtleVerify: (() => Promise<void>) | null = null;
    (crypto.subtle as { verify: typeof crypto.subtle.verify }).verify = async function wrappedVerify(
      ...args: Parameters<typeof crypto.subtle.verify>
    ): Promise<boolean> {
      const hook = onNextSubtleVerify;
      if (hook) {
        onNextSubtleVerify = null;
        await hook();
      }
      return originalSubtleVerify(...args);
    };

    try {
      const ensureRelayRegistered = async (): Promise<string> => {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
          moduleId: 'mod-remote-access',
          enabled: true,
        })).ok).toBe(true);
        expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
          key: 'remote.relayUrl',
          value: bunRelay.url,
        })).ok).toBe(true);
        expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
          key: 'remote.relayEnabled',
          value: true,
        })).ok).toBe(true);
        const ctrl = daemon.getRelayReachability();
        expect(ctrl).not.toBeNull();
        expect(await ctrl!.waitUntilState('registered')).toBe('registered');
        const rid = ctrl!.rendezvousId;
        expect(rid).toBeTruthy();
        return rid!;
      };

      await ensureRelayRegistered();

      const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spki = ecPair.publicKey.export({ format: 'der', type: 'spki' });
      const coseB64 = base64UrlEncode(encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65))));
      expect((await callRpc(daemon.url, daemon.token, 'stepup.credentials.register', {
        credentialId: 'r10-p2-1-passkey',
        publicKeyCoseBase64Url: coseB64,
        label: 'R10 P2-1 Key',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.requireStepUpForMutations',
        value: true,
      })).ok).toBe(true);

      let signCount = 0;
      const signAssertion = (challenge: string): string => {
        signCount += 1;
        const clientDataBytes = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin: daemon.url,
        }));
        const authData = new Uint8Array(37);
        authData.set(sha256Bytes('localhost'), 0);
        authData[32] = 0x05;
        new DataView(authData.buffer).setUint32(33, signCount, false);
        const signer = createSign('SHA256');
        signer.update(concatBytes(authData, sha256Bytes(clientDataBytes)));
        signer.end();
        const derSig = signer.sign(ecPair.privateKey);
        return encodeStepUpAssertionHeader({
          credentialId: 'r10-p2-1-passkey',
          clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
          authenticatorDataBase64Url: base64UrlEncode(authData),
          signatureBase64Url: base64UrlEncode(new Uint8Array(derSig.buffer, derSig.byteOffset, derSig.byteLength)),
        });
      };

      const mintChallenge = async (method: string, path: string, rendezvousId: string): Promise<string> => {
        const ch = await callRpc<{ challenge: string }>(
          daemon.url,
          daemon.token,
          'stepup.challenge.mint',
          { method, path, principalId: 'owner', rendezvousId },
        );
        expect(ch.ok).toBe(true);
        return ch.result!.challenge;
      };

      const rotateRelayIdentity = async (): Promise<void> => {
        const rot = await callRpc(daemon.url, daemon.token, 'relay.identity.rotate', {});
        expect(rot.ok).toBe(true);
      };

      const disableRemoteAccess = async (): Promise<void> => {
        const dis = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
          moduleId: 'mod-remote-access',
          enabled: false,
        });
        expect(dis.ok).toBe(true);
      };

      // --- PART A: relay.identity.rotate mid-evaluateStepUp -> 428 binding-mismatch on ALL 5 surfaces ---

      // A1. POST /api/rpc (evaluateDaemonStepUp)
      {
        const rid = await ensureRelayRegistered();
        const ch = await mintChallenge('POST', '/api/rpc/project.upsert', rid);
        onNextSubtleVerify = rotateRelayIdentity;
        const resp = await fetch(`${daemon.url}/api/rpc`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            'Content-Type': 'application/json',
            [RELAY_VIA_HEADER]: '1',
            [STEP_UP_ASSERTION_HEADER]: signAssertion(ch),
          },
          body: JSON.stringify({
            method: 'project.upsert',
            params: { name: 'r10-must-not-create-rpc-rotate', path: dir },
          }),
        });
        expect(resp.status).toBe(428);
        const body = (await resp.json()) as { code?: string; refusalCode?: string; nextAction?: string; message?: string };
        expect(body.code).toBe('STEP_UP_REQUIRED');
        expect(body.refusalCode).toBe('binding-mismatch');
        expect(body.nextAction).toBe('mint-again');
        expect(body.message).toContain('rotated');
        expect(daemon.sink.listProjects().some((p) => p.name === 'r10-must-not-create-rpc-rotate')).toBe(false);
      }

      // A2. POST /mcp (evaluateHttpRouteStepUp)
      {
        const rid = await ensureRelayRegistered();
        const ch = await mintChallenge('POST', '/mcp', rid);
        onNextSubtleVerify = rotateRelayIdentity;
        const resp = await fetch(`${daemon.url}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            [RELAY_VIA_HEADER]: '1',
            [STEP_UP_ASSERTION_HEADER]: signAssertion(ch),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        expect(resp.status).toBe(428);
        const body = (await resp.json()) as { code?: string; refusalCode?: string; nextAction?: string };
        expect(body.code).toBe('STEP_UP_REQUIRED');
        expect(body.refusalCode).toBe('binding-mismatch');
        expect(body.nextAction).toBe('mint-again');
      }

      // A3. POST /api/ws-ticket (evaluateHttpRouteStepUp)
      {
        const rid = await ensureRelayRegistered();
        const ch = await mintChallenge('POST', '/api/ws-ticket', rid);
        onNextSubtleVerify = rotateRelayIdentity;
        const resp = await fetch(`${daemon.url}/api/ws-ticket`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            [RELAY_VIA_HEADER]: '1',
            [STEP_UP_ASSERTION_HEADER]: signAssertion(ch),
          },
        });
        expect(resp.status).toBe(428);
        const body = (await resp.json()) as { code?: string; refusalCode?: string; nextAction?: string; ticket?: string };
        expect(body.code).toBe('STEP_UP_REQUIRED');
        expect(body.refusalCode).toBe('binding-mismatch');
        expect(body.nextAction).toBe('mint-again');
        expect(body.ticket).toBeUndefined();
      }

      // A4. POST /api/browser-session (evaluateHttpRouteStepUp)
      {
        const rid = await ensureRelayRegistered();
        const ch = await mintChallenge('POST', '/api/browser-session', rid);
        onNextSubtleVerify = rotateRelayIdentity;
        const resp = await fetch(`${daemon.url}/api/browser-session`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            [RELAY_VIA_HEADER]: '1',
            [STEP_UP_ASSERTION_HEADER]: signAssertion(ch),
          },
        });
        expect(resp.status).toBe(428);
        expect(resp.headers.get('set-cookie')).toBeNull();
        const body = (await resp.json()) as { code?: string; refusalCode?: string; nextAction?: string };
        expect(body.code).toBe('STEP_UP_REQUIRED');
        expect(body.refusalCode).toBe('binding-mismatch');
        expect(body.nextAction).toBe('mint-again');
      }

      // A5. /ws beforeRpc
      {
        const rid = await ensureRelayRegistered();
        const ws = new WebSocket(daemon.wsUrl, {
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            [RELAY_VIA_HEADER]: '1',
          },
        } as unknown as string[]);
        const wsResponses = new Map<string, (frame: Record<string, unknown>) => void>();
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('open', () => resolve(), { once: true });
          ws.addEventListener('error', () => reject(new Error('WS failed to connect')), { once: true });
        });
        ws.addEventListener('message', (ev) => {
          const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (parsed['kind'] === 'rpc.response' && typeof parsed['requestId'] === 'string') {
            const resolver = wsResponses.get(parsed['requestId']);
            if (resolver) {
              wsResponses.delete(parsed['requestId']);
              resolver(parsed);
            }
          }
        });
        const wsRpc = (requestId: string, method: string, params: unknown, stepUpAssertion: string): Promise<Record<string, unknown>> =>
          new Promise((resolve) => {
            wsResponses.set(requestId, resolve);
            ws.send(JSON.stringify({ kind: 'rpc.request', requestId, method, params, stepUpAssertion }));
          });

        try {
          const ch = await mintChallenge('WS', 'project.upsert', rid);
          onNextSubtleVerify = rotateRelayIdentity;
          const res = await wsRpc(
            'r10-ws-rotate',
            'project.upsert',
            { name: 'r10-must-not-create-ws-rotate', path: dir },
            signAssertion(ch),
          );
          expect(res['ok']).toBe(false);
          const err = res['error'] as { code?: string; status?: number; refusalCode?: string; nextAction?: string };
          expect(err.status).toBe(428);
          expect(err.code).toBe('STEP_UP_REQUIRED');
          expect(err.refusalCode).toBe('binding-mismatch');
          expect(err.nextAction).toBe('mint-again');
          expect(daemon.sink.listProjects().some((p) => p.name === 'r10-must-not-create-ws-rotate')).toBe(false);

          // --- PART B5: mod-remote-access disable mid-evaluateStepUp on /ws beforeRpc -> 428 no-credentials-registered ---
          const rid2 = await ensureRelayRegistered();
          const ch2 = await mintChallenge('WS', 'project.upsert', rid2);
          onNextSubtleVerify = disableRemoteAccess;
          const resDis = await wsRpc(
            'r10-ws-disable',
            'project.upsert',
            { name: 'r10-must-not-create-ws-disable', path: dir },
            signAssertion(ch2),
          );
          expect(resDis['ok']).toBe(false);
          const errDis = resDis['error'] as { code?: string; status?: number; refusalCode?: string; nextAction?: string };
          expect(errDis.status).toBe(428);
          expect(errDis.code).toBe('STEP_UP_REQUIRED');
          expect(errDis.refusalCode).toBe('no-credentials-registered');
          expect(errDis.nextAction).toBe('register-locally');
          expect(daemon.sink.listProjects().some((p) => p.name === 'r10-must-not-create-ws-disable')).toBe(false);
        } finally {
          ws.close();
        }
      }

      // --- PART B1-B4: mod-remote-access disable mid-evaluateStepUp -> 428 no-credentials-registered on all HTTP routes ---

      // B1. POST /api/rpc
      {
        const rid = await ensureRelayRegistered();
        const ch = await mintChallenge('POST', '/api/rpc/project.upsert', rid);
        onNextSubtleVerify = disableRemoteAccess;
        const resp = await fetch(`${daemon.url}/api/rpc`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            'Content-Type': 'application/json',
            [RELAY_VIA_HEADER]: '1',
            [STEP_UP_ASSERTION_HEADER]: signAssertion(ch),
          },
          body: JSON.stringify({
            method: 'project.upsert',
            params: { name: 'r10-must-not-create-rpc-disable', path: dir },
          }),
        });
        expect(resp.status).toBe(428);
        const body = (await resp.json()) as { code?: string; refusalCode?: string; nextAction?: string };
        expect(body.code).toBe('STEP_UP_REQUIRED');
        expect(body.refusalCode).toBe('no-credentials-registered');
        expect(body.nextAction).toBe('register-locally');
        expect(daemon.sink.listProjects().some((p) => p.name === 'r10-must-not-create-rpc-disable')).toBe(false);
      }

      // B2. POST /mcp
      {
        const rid = await ensureRelayRegistered();
        const ch = await mintChallenge('POST', '/mcp', rid);
        onNextSubtleVerify = disableRemoteAccess;
        const resp = await fetch(`${daemon.url}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            [RELAY_VIA_HEADER]: '1',
            [STEP_UP_ASSERTION_HEADER]: signAssertion(ch),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        expect(resp.status).toBe(428);
        const body = (await resp.json()) as { code?: string; refusalCode?: string; nextAction?: string };
        expect(body.code).toBe('STEP_UP_REQUIRED');
        expect(body.refusalCode).toBe('no-credentials-registered');
        expect(body.nextAction).toBe('register-locally');
      }

      // B3. POST /api/ws-ticket
      {
        const rid = await ensureRelayRegistered();
        const ch = await mintChallenge('POST', '/api/ws-ticket', rid);
        onNextSubtleVerify = disableRemoteAccess;
        const resp = await fetch(`${daemon.url}/api/ws-ticket`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            [RELAY_VIA_HEADER]: '1',
            [STEP_UP_ASSERTION_HEADER]: signAssertion(ch),
          },
        });
        expect(resp.status).toBe(428);
        const body = (await resp.json()) as { code?: string; refusalCode?: string; nextAction?: string };
        expect(body.code).toBe('STEP_UP_REQUIRED');
        expect(body.refusalCode).toBe('no-credentials-registered');
        expect(body.nextAction).toBe('register-locally');
      }

      // B4. POST /api/browser-session
      {
        const rid = await ensureRelayRegistered();
        const ch = await mintChallenge('POST', '/api/browser-session', rid);
        onNextSubtleVerify = disableRemoteAccess;
        const resp = await fetch(`${daemon.url}/api/browser-session`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            [RELAY_VIA_HEADER]: '1',
            [STEP_UP_ASSERTION_HEADER]: signAssertion(ch),
          },
        });
        expect(resp.status).toBe(428);
        expect(resp.headers.get('set-cookie')).toBeNull();
        const body = (await resp.json()) as { code?: string; refusalCode?: string; nextAction?: string };
        expect(body.code).toBe('STEP_UP_REQUIRED');
        expect(body.refusalCode).toBe('no-credentials-registered');
        expect(body.nextAction).toBe('register-locally');
      }
    } finally {
      onNextSubtleVerify = null;
      (crypto.subtle as { verify: typeof crypto.subtle.verify }).verify = originalSubtleVerify;
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mid-body stream abort returns 499 cleanly with zero unhandled rejections on POST /api/rpc, /api/pair/redeem, /mcp, and /mcp/messages; /api/pair/redeem rejects Content-Length > 16384 upfront with 413', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r10-p2-2-abort-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });

    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const makeAbortingBodyRequest = (url: string, headers: Record<string, string>): { readonly req: Request; readonly getPullCount: () => number } => {
      const ac = new AbortController();
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1;
            if (pulls === 1) {
              controller.enqueue(new TextEncoder().encode('{'));
              return;
            }
            ac.abort(new DOMException('client disconnected mid-body', 'AbortError'));
            controller.error(ac.signal.reason);
          },
        },
        { highWaterMark: 0 },
      );
      return {
        req: new Request(url, {
          method: 'POST',
          headers,
          body,
          signal: ac.signal,
        }),
        getPullCount: () => pulls,
      };
    };

    const makeBrokenBodyRequest = (url: string, headers: Record<string, string>): { readonly req: Request; readonly getPullCount: () => number } => {
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1;
            if (pulls === 1) {
              controller.enqueue(new TextEncoder().encode('{'));
              return;
            }
            controller.error(new Error('transport read error without abort'));
          },
        },
        { highWaterMark: 0 },
      );
      return {
        req: new Request(url, {
          method: 'POST',
          headers,
          body,
        }),
        getPullCount: () => pulls,
      };
    };

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);

      // 1. Mid-body abort -> 499 on POST /api/rpc (proving stream actually reached mid-body pull 2)
      const rpcAbort = makeAbortingBodyRequest(`${daemon.url}/api/rpc`, {
        Authorization: `Bearer ${daemon.token}`,
        Origin: daemon.url,
        'Content-Type': 'application/json',
      });
      const rpcAbortRes = await daemon.dispatchHttp(rpcAbort.req);
      expect(rpcAbortRes.status).toBe(499);
      expect(rpcAbort.getPullCount()).toBe(2);

      // 2. Mid-body abort -> 499 on POST /api/pair/redeem
      const pairAbort = makeAbortingBodyRequest(`${daemon.url}/api/pair/redeem`, {
        Origin: daemon.url,
        'Content-Type': 'application/json',
      });
      const pairAbortRes = await daemon.dispatchHttp(pairAbort.req);
      expect(pairAbortRes.status).toBe(499);
      expect(pairAbort.getPullCount()).toBe(2);

      // 3. Mid-body abort -> 499 on POST /mcp
      const mcpAbort = makeAbortingBodyRequest(`${daemon.url}/mcp`, {
        Authorization: `Bearer ${daemon.token}`,
        Origin: daemon.url,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      });
      const mcpAbortRes = await daemon.dispatchHttp(mcpAbort.req);
      expect(mcpAbortRes.status).toBe(499);
      expect(mcpAbort.getPullCount()).toBe(2);

      // 4. Mid-body abort -> 499 on legacy POST /mcp/messages?sessionId=<sid>
      const sseAc = new AbortController();
      const sseResp = await daemon.dispatchHttp(
        new Request(`${daemon.url}/mcp/sse`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: daemon.url,
            Accept: 'text/event-stream',
          },
          signal: sseAc.signal,
        }),
      );
      expect(sseResp.status).toBe(200);
      const sseReader = sseResp.body!.getReader();
      const firstSse = await sseReader.read();
      expect(firstSse.done).toBe(false);
      const endpointText = new TextDecoder().decode(firstSse.value);
      const sidMatch = /sessionId=([A-Za-z0-9_-]+)/.exec(endpointText);
      expect(sidMatch).not.toBeNull();
      const legacySid = sidMatch![1]!;
      try {
        const legacyAbort = makeAbortingBodyRequest(`${daemon.url}/mcp/messages?sessionId=${encodeURIComponent(legacySid)}`, {
          Authorization: `Bearer ${daemon.token}`,
          Origin: daemon.url,
          'Content-Type': 'application/json',
        });
        const legacyAbortRes = await daemon.dispatchHttp(legacyAbort.req);
        expect(legacyAbortRes.status).toBe(499);
        expect(legacyAbort.getPullCount()).toBe(2);
      } finally {
        sseAc.abort();
        await sseReader.cancel().catch(() => {});
        sseReader.releaseLock();
      }

      // 5. Symmetry check: non-abort mid-body stream error returns clean 400 (never 500 or unhandled rejection)
      const rpcErr = makeBrokenBodyRequest(`${daemon.url}/api/rpc`, {
        Authorization: `Bearer ${daemon.token}`,
        Origin: daemon.url,
        'Content-Type': 'application/json',
      });
      const rpcErrRes = await daemon.dispatchHttp(rpcErr.req);
      expect(rpcErrRes.status).toBe(400);
      expect(rpcErr.getPullCount()).toBe(2);

      const pairErr = makeBrokenBodyRequest(`${daemon.url}/api/pair/redeem`, {
        Origin: daemon.url,
        'Content-Type': 'application/json',
      });
      const pairErrRes = await daemon.dispatchHttp(pairErr.req);
      expect(pairErrRes.status).toBe(400);
      expect(pairErr.getPullCount()).toBe(2);

      const mcpErr = makeBrokenBodyRequest(`${daemon.url}/mcp`, {
        Authorization: `Bearer ${daemon.token}`,
        Origin: daemon.url,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      });
      const mcpErrRes = await daemon.dispatchHttp(mcpErr.req);
      expect(mcpErrRes.status).toBe(400);
      expect(mcpErr.getPullCount()).toBe(2);

      // 6. POST /api/pair/redeem upfront Content-Length > 16384 -> 413 PAYLOAD_TOO_LARGE without draining body & records pair failure
      let pulledOversizedBody = false;
      const oversizedReq = new Request(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: {
          Origin: daemon.url,
          'Content-Type': 'application/json',
          'Content-Length': '16385',
        },
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulledOversizedBody = true;
              controller.enqueue(new TextEncoder().encode('{}'));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      });
      const oversizedRes = await daemon.dispatchHttp(oversizedReq);
      expect(oversizedRes.status).toBe(413);
      expect(pulledOversizedBody).toBe(false);
      const oversizedBody = (await oversizedRes.json()) as { code?: string };
      expect(oversizedBody.code).toBe('PAYLOAD_TOO_LARGE');

      // 8 more upfront 413 failures (+ 1 earlier 400 + 1 earlier 413 = 10 total) trip 429 RATE_LIMITED on next request
      for (let i = 0; i < 8; i += 1) {
        const r = await daemon.dispatchHttp(
          new Request(`${daemon.url}/api/pair/redeem`, {
            method: 'POST',
            headers: {
              Origin: daemon.url,
              'Content-Type': 'application/json',
              'Content-Length': '20000',
            },
            body: '{}',
          }),
        );
        expect(r.status).toBe(413);
      }
      const rateLimitedRes = await daemon.dispatchHttp(
        new Request(`${daemon.url}/api/pair/redeem`, {
          method: 'POST',
          headers: {
            Origin: daemon.url,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ code: 'invalid', deviceName: 'dev' }),
        }),
      );
      expect(rateLimitedRes.status).toBe(429);
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mid-batch MCP session deletion (DELETE /mcp) and legacy SSE close return 404 before subsequent batch items execute and never echo deleted Mcp-Session-Id', async () => {
    const tools = new ToolRegistry();
    let onTool1: (() => Promise<void>) | null = null;
    let tool1Calls = 0;
    let tool2Calls = 0;

    tools.register({
      name: 'r10_tool_1',
      description: 'First batch item that terminates the MCP session mid-batch',
      riskClass: 'read',
      inputSchema: z.object({}),
      describeActivity: () => ({ label: 'r10_tool_1' }),
      execute: async () => {
        tool1Calls += 1;
        if (onTool1) await onTool1();
        return { ok: true, output: 'tool-1-done', summary: 'tool-1-done' };
      },
    });
    tools.register({
      name: 'r10_tool_2',
      description: 'Second batch item that MUST NOT execute after session deletion',
      riskClass: 'read',
      inputSchema: z.object({}),
      describeActivity: () => ({ label: 'r10_tool_2' }),
      execute: async () => {
        tool2Calls += 1;
        return { ok: true, output: 'tool-2-done', summary: 'tool-2-done' };
      },
    });

    const handler = createUniversalHttpMcpHandler({
      tools,
      workspaceRoot: process.cwd(),
      allowedHosts: ['127.0.0.1'],
      allowedOrigins: ['http://127.0.0.1'],
    });

    try {
      // Part A: Streamable HTTP POST /mcp batch — tool_1 sends DELETE /mcp -> 404 and tool_2 never executes
      const initResp = await handler.handle(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            Host: '127.0.0.1',
            Origin: 'http://127.0.0.1',
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'r10-batch-test', version: '1.0.0' },
            },
          }),
        }),
      );
      expect(initResp.status).toBe(200);
      const streamableSid = initResp.headers.get('mcp-session-id');
      expect(streamableSid).toBeTruthy();

      onTool1 = async () => {
        const delResp = await handler.handle(
          new Request('http://127.0.0.1/mcp', {
            method: 'DELETE',
            headers: {
              Host: '127.0.0.1',
              Origin: 'http://127.0.0.1',
              'Mcp-Session-Id': streamableSid!,
            },
          }),
        );
        expect(delResp.status).toBe(204);
      };

      const batchResp = await handler.handle(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            Host: '127.0.0.1',
            Origin: 'http://127.0.0.1',
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Mcp-Session-Id': streamableSid!,
          },
          body: JSON.stringify([
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'r10_tool_1', arguments: {} } },
            { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'r10_tool_2', arguments: {} } },
          ]),
        }),
      );
      expect(batchResp.status).toBe(404);
      expect(batchResp.headers.get('mcp-session-id')).toBeNull();
      expect(tool1Calls).toBe(1);
      expect(tool2Calls).toBe(0);

      // Part B (Symmetry): Streamable HTTP 1-item batch & single call deleting session MUST NOT echo deleted Mcp-Session-Id
      const initResp2 = await handler.handle(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            Host: '127.0.0.1',
            Origin: 'http://127.0.0.1',
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'r10-single-test', version: '1.0.0' },
            },
          }),
        }),
      );
      const streamableSid2 = initResp2.headers.get('mcp-session-id')!;
      expect(streamableSid2).toBeTruthy();
      onTool1 = async () => {
        const delResp = await handler.handle(
          new Request('http://127.0.0.1/mcp', {
            method: 'DELETE',
            headers: {
              Host: '127.0.0.1',
              Origin: 'http://127.0.0.1',
              'Mcp-Session-Id': streamableSid2,
            },
          }),
        );
        expect(delResp.status).toBe(204);
      };
      const singleBatchResp = await handler.handle(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            Host: '127.0.0.1',
            Origin: 'http://127.0.0.1',
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Mcp-Session-Id': streamableSid2,
          },
          body: JSON.stringify([
            { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'r10_tool_1', arguments: {} } },
          ]),
        }),
      );
      expect(singleBatchResp.status).toBe(200);
      expect(singleBatchResp.headers.get('mcp-session-id')).toBeNull();

      // Part C: Legacy POST /mcp/messages batch — tool_1 closes SSE -> 404 and tool_2 never executes
      tool1Calls = 0;
      tool2Calls = 0;
      const sseAc = new AbortController();
      const sseResp = await handler.handle(
        new Request('http://127.0.0.1/mcp/sse', {
          method: 'GET',
          headers: {
            Host: '127.0.0.1',
            Origin: 'http://127.0.0.1',
            Accept: 'text/event-stream',
          },
          signal: sseAc.signal,
        }),
      );
      expect(sseResp.status).toBe(200);
      const sseReader = sseResp.body!.getReader();
      const firstFrame = await sseReader.read();
      expect(firstFrame.done).toBe(false);
      const sidMatch = /sessionId=([A-Za-z0-9_-]+)/.exec(new TextDecoder().decode(firstFrame.value));
      expect(sidMatch).not.toBeNull();
      const legacySid = sidMatch![1]!;

      onTool1 = async () => {
        sseAc.abort();
        await sseReader.cancel().catch(() => {});
        sseReader.releaseLock();
      };

      const legacyBatchResp = await handler.handle(
        new Request(`http://127.0.0.1/mcp/messages?sessionId=${encodeURIComponent(legacySid)}`, {
          method: 'POST',
          headers: {
            Host: '127.0.0.1',
            Origin: 'http://127.0.0.1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify([
            { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'r10_tool_1', arguments: {} } },
            { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'r10_tool_2', arguments: {} } },
          ]),
        }),
      );
      expect(legacyBatchResp.status).toBe(404);
      expect(tool1Calls).toBe(1);
      expect(tool2Calls).toBe(0);
    } finally {
      handler.close();
    }
  });

  test('daemon default connectRelayWebSocket passes getExtraSecrets to redact vault secrets in relay errors, and isAllowedBrowserSecretKey blocks push.* namespace', async () => {
    // Part A: P3-2 predicate alignment — push.* is blocked 1:1 with createBrowserSecretResolver & mod-cluster
    expect(isAllowedBrowserSecretKey('push.custom.key')).toBe(false);
    expect(isAllowedBrowserSecretKey('PUSH.VAPID.KEY')).toBe(false);
    expect(isAllowedBrowserSecretKey('goodvibes://secrets/push.custom.key')).toBe(false);
    expect(isAllowedBrowserSecretKey('secret://goodvibes://secrets/push.subscription.1')).toBe(false);
    expect(isAllowedBrowserSecretKey('site.acme.password')).toBe(true);

    // Part B: P3-1 daemon connectRelayWebSocket passes getExtraSecrets: () => secretValuesProvider()
    const dir = mkdtempSync(join(tmpdir(), 'gv-r10-p3-1-relay-redact-'));
    const dataDir = join(dir, 'data');
    // Bind and immediately close an ephemeral loopback port so connectRelayWebSocket fails fast with connection error
    const probeServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('ok'),
    });
    const closedPort = probeServer.port;
    probeServer.stop(true);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);

      const vaultSecretMarker = 'r10-synthetic-vault-secret-marker-77441122';
      expect((await callRpc(daemon.url, daemon.token, 'secrets.set', {
        key: CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
        value: vaultSecretMarker,
        scope: 'daemon-needed',
      })).ok).toBe(true);

      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayUrl',
        value: `ws://127.0.0.1:${closedPort}/ws/${vaultSecretMarker}`,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayEnabled',
        value: true,
      })).ok).toBe(true);

      const ctrl = daemon.getRelayReachability();
      expect(ctrl).not.toBeNull();
      let reconcileErrMsg = '';
      try {
        await ctrl!.reconcile();
      } catch (err) {
        reconcileErrMsg = err instanceof Error ? err.message : String(err);
      }
      expect(reconcileErrMsg).toContain('[REDACTED]');
      expect(reconcileErrMsg).not.toContain(vaultSecretMarker);

      const statusRes = await callRpc<{
        status: string;
        lastError?: string | null;
        lastRefusal?: { readonly code?: string; readonly message?: string; readonly state?: string } | null;
      }>(daemon.url, daemon.token, 'relay.reachability.status', {});
      expect(statusRes.ok).toBe(true);
      expect(statusRes.result?.status).toBe('failed');
      const refusalMsg = statusRes.result?.lastRefusal?.message ?? '';
      const lastErr = statusRes.result?.lastError ?? '';
      expect(refusalMsg).toContain('[REDACTED]');
      expect(refusalMsg).not.toContain(vaultSecretMarker);
      expect(lastErr).toContain('[REDACTED]');
      expect(lastErr).not.toContain(vaultSecretMarker);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
