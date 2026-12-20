import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PreviewTargetRecord } from '@goodvibes/contracts';
import { NativeAgentDriver } from '@goodvibes/driver-native';
import { gateRegistry, saveGateCalibrationRecord, type GateCalibrationRecord } from '@goodvibes/policy';
import type { StoredPhoneCommand } from './phone-command-store.ts';
import { startDaemon } from './server.ts';

interface RpcResponse<T = unknown> {
  readonly ok: boolean;
  readonly result?: T;
  readonly message?: string;
}

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params?: unknown,
): Promise<RpcResponse<T>> {
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ method, params }),
  });
  const body = (await res.json()) as {
    readonly ok?: boolean;
    readonly result?: T;
    readonly error?: string | { readonly message?: string };
    readonly message?: string;
  };
  const errMsg = typeof body.error === 'string'
    ? body.error
    : typeof body.error === 'object' && body.error !== null && typeof body.error.message === 'string'
      ? body.error.message
      : body.message;
  return {
    ok: res.ok && body.ok === true,
    ...(body.result !== undefined ? { result: body.result } : {}),
    ...(errMsg !== undefined ? { message: errMsg } : {}),
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function pairDevice(
  baseUrl: string,
  ownerToken: string,
  opts: {
    readonly deviceName: string;
    readonly principalId: string;
    readonly scopes: readonly string[];
  },
): Promise<{ readonly deviceId: string; readonly bearerToken: string }> {
  const codeRes = await callRpc<{ readonly code: string }>(baseUrl, ownerToken, 'remote.createPairingCode', {
    scopes: opts.scopes,
  });
  expect(codeRes.ok).toBe(true);
  const redeemRes = await fetch(`${baseUrl}/api/pair/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: codeRes.result!.code,
      deviceName: opts.deviceName,
      principalId: opts.principalId,
    }),
  });
  expect(redeemRes.status).toBe(200);
  const redeemed = (await redeemRes.json()) as {
    readonly device: { readonly id: string };
    readonly bearerToken: string;
  };
  return { deviceId: redeemed.device.id, bearerToken: redeemed.bearerToken };
}

async function createPeerToken(baseUrl: string, ownerToken: string, label: string): Promise<string> {
  const peerCreated = await callRpc<{ readonly bearerToken: string }>(baseUrl, ownerToken, 'peers.createLink', {
    label,
    url: 'https://peer.example.test',
    linkOrigin: 'peer.example.test',
    requestedCeiling: 'jev-decides',
  });
  expect(peerCreated.ok).toBe(true);
  return peerCreated.result!.bearerToken;
}

async function mintSessionScopedContinuationToken(
  baseUrl: string,
  ownerToken: string,
  deviceId: string,
  sessionId: string,
  scopes: readonly string[] = ['session:read', 'session:write'],
): Promise<string> {
  const minted = await callRpc<{ readonly continuationToken: string }>(
    baseUrl,
    ownerToken,
    'pairing.continuation.mint',
    {
      deviceId,
      principalId: `scoped-${deviceId}`,
      sessionId,
      targetSurface: 'web',
      scopes,
    },
  );
  expect(minted.ok).toBe(true);
  return minted.result!.continuationToken;
}

function makeCalibrationRecord(endpoint: string, model: string, passed = true): GateCalibrationRecord {
  return {
    at: '2026-12-20T00:00:00.000Z',
    endpoint,
    model,
    observedModels: [model],
    decisions: gateRegistry.list().map((d) => ({
      name: d.name,
      version: d.version,
      accuracy: Math.max(0.95, d.accuracyFloor),
      automaticAccuracy: Math.max(0.96, d.accuracyFloor),
      accuracyFloor: d.accuracyFloor,
      checks: 40,
      passed,
    })),
    passed,
    bands: {
      byDecision: {
        'engine.gate.side-effect.outward': {
          yes: { actAt: 0.92, confirmAt: 0.75 },
          no: { actAt: 0.92, confirmAt: 0.75 },
        },
      },
    },
  };
}

describe('Core Daemon RPC Surface Coverage (cache, calibration, phone, contextWindows, preview, github boundaries)', () => {
  test('cache.metrics returns live prompt-cache telemetry and enforces read/peer/session-scope auth boundaries', async () => {
    const dir = makeTempDir('gv-rpc-cache-');
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);

      // 1. Initial metrics are zeroed
      const initial = await callRpc<{
        readonly metrics: {
          readonly turnsRecorded: number;
          readonly totalFreshInputTokens: number;
          readonly totalCacheReadTokens: number;
          readonly totalCacheWriteTokens: number;
          readonly totalCacheWriteLongTokens: number;
          readonly hitRate: number;
        };
      }>(daemon.url, daemon.token, 'cache.metrics', {});
      expect(initial.ok).toBe(true);
      expect(initial.result?.metrics).toEqual({
        turnsRecorded: 0,
        totalFreshInputTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0,
        totalCacheWriteLongTokens: 0,
        hitRate: 0,
      });

      // 2. Record native turns and verify live telemetry calculation
      const native = daemon.drivers.get('native');
      expect(native instanceof NativeAgentDriver).toBe(true);
      if (native instanceof NativeAgentDriver) {
        native.cacheHits.recordTurn({
          inputTokens: 200,
          cacheReadTokens: 600,
          cacheWriteTokens: 200,
          cacheWriteLongTokens: 50,
        });
        native.cacheHits.recordTurn({
          inputTokens: 100,
          cacheReadTokens: 900,
          cacheWriteTokens: 0,
        });
      }

      const afterTurns = await callRpc<{
        readonly metrics: {
          readonly turnsRecorded: number;
          readonly totalFreshInputTokens: number;
          readonly totalCacheReadTokens: number;
          readonly totalCacheWriteTokens: number;
          readonly totalCacheWriteLongTokens: number;
          readonly hitRate: number;
        };
      }>(daemon.url, daemon.token, 'cache.metrics', {});
      expect(afterTurns.ok).toBe(true);
      expect(afterTurns.result?.metrics.turnsRecorded).toBe(2);
      expect(afterTurns.result?.metrics.totalFreshInputTokens).toBe(300);
      expect(afterTurns.result?.metrics.totalCacheReadTokens).toBe(1500);
      expect(afterTurns.result?.metrics.totalCacheWriteTokens).toBe(200);
      expect(afterTurns.result?.metrics.totalCacheWriteLongTokens).toBe(50);
      expect(afterTurns.result?.metrics.hitRate).toBeCloseTo(1500 / 2000, 6);

      // 3. Principal boundaries: session:read device allowed; write-only device, peer, and session-scoped token denied
      const readDevice = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'Cache Reader',
        principalId: 'cache-reader',
        scopes: ['session:read'],
      });
      const writeOnlyDevice = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'Write Only',
        principalId: 'cache-writer',
        scopes: ['session:write'],
      });
      const peerToken = await createPeerToken(daemon.url, daemon.token, 'Cache Peer');
      const proj = await callRpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'CacheProj',
        path: wsDir,
      });
      const sess = await callRpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'CacheSess',
      });
      const scopedToken = await mintSessionScopedContinuationToken(
        daemon.url,
        daemon.token,
        readDevice.deviceId,
        sess.result!.id,
        ['session:read'],
      );

      expect((await callRpc(daemon.url, readDevice.bearerToken, 'cache.metrics', {})).ok).toBe(true);

      const deniedWriteOnly = await callRpc(daemon.url, writeOnlyDevice.bearerToken, 'cache.metrics', {});
      expect(deniedWriteOnly.ok).toBe(false);
      expect(deniedWriteOnly.message ?? '').toMatch(/session:read/i);

      const deniedPeer = await callRpc(daemon.url, peerToken, 'cache.metrics', {});
      expect(deniedPeer.ok).toBe(false);
      expect(deniedPeer.message ?? '').toMatch(/Peer link/i);

      const deniedScoped = await callRpc(daemon.url, scopedToken, 'cache.metrics', {});
      expect(deniedScoped.ok).toBe(false);
      expect(deniedScoped.message ?? '').toMatch(/Forbidden|scoped/i);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('calibration.reload hot-reloads gate-calibration.json from disk and enforces admin-only auth boundary', async () => {
    const dir = makeTempDir('gv-rpc-cal-');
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
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);

      // 1. With decision.policy = 'no-decision-model', calibration.reload reports unconfigured cleanly
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'decision.policy', value: 'no-decision-model' })).ok).toBe(true);
      const unconfigured = await callRpc<{
        readonly ok: boolean;
        readonly configured: boolean;
        readonly target: unknown;
        readonly calibrated: boolean;
        readonly calibrationRecord: unknown;
      }>(daemon.url, daemon.token, 'calibration.reload', {});
      expect(unconfigured.ok).toBe(true);
      expect(unconfigured.result?.ok).toBe(true);
      expect(unconfigured.result?.configured).toBe(false);
      expect(unconfigured.result?.target).toBeNull();
      expect(unconfigured.result?.calibrated).toBe(false);
      expect(unconfigured.result?.calibrationRecord).toBeNull();

      // 2. Configure a local System One decision target (still uncalibrated on disk)
      const endpoint = 'http://127.0.0.1:18080';
      const model = 'local-cal-reload-7b';
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'decision.policy', value: 'hybrid' })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'decision.baseUrl', value: endpoint })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'decision.model', value: model })).ok).toBe(true);

      const configuredUncal = await callRpc<{
        readonly ok: boolean;
        readonly configured: boolean;
        readonly target: { readonly endpoint: string; readonly model: string } | null;
        readonly calibrated: boolean;
        readonly calibrationRecord: GateCalibrationRecord | null;
      }>(daemon.url, daemon.token, 'calibration.reload', {});
      expect(configuredUncal.ok).toBe(true);
      expect(configuredUncal.result?.configured).toBe(true);
      expect(configuredUncal.result?.target?.endpoint).toBe(endpoint);
      expect(configuredUncal.result?.target?.model).toBe(model);
      expect(configuredUncal.result?.calibrated).toBe(false);
      expect(configuredUncal.result?.calibrationRecord).toBeNull();

      // 3. Write a valid gate-calibration.json on disk -> calibration.reload picks it up live!
      saveGateCalibrationRecord(dataDir, makeCalibrationRecord(endpoint, model, true));

      const reloaded = await callRpc<{
        readonly ok: boolean;
        readonly configured: boolean;
        readonly target: { readonly endpoint: string; readonly model: string } | null;
        readonly calibrated: boolean;
        readonly calibrationRecord: GateCalibrationRecord | null;
      }>(daemon.url, daemon.token, 'calibration.reload', {});
      expect(reloaded.ok).toBe(true);
      expect(reloaded.result?.ok).toBe(true);
      expect(reloaded.result?.configured).toBe(true);
      expect(reloaded.result?.calibrated).toBe(true);
      expect(reloaded.result?.calibrationRecord?.model).toBe(model);
      expect(reloaded.result?.calibrationRecord?.endpoint).toBe(endpoint);
      expect(reloaded.result?.calibrationRecord?.passed).toBe(true);

      // 4. Overwrite with a failed calibration record (passed: false) -> fail closed to uncalibrated
      saveGateCalibrationRecord(dataDir, makeCalibrationRecord(endpoint, model, false));
      const reloadedFailed = await callRpc<{
        readonly ok: boolean;
        readonly calibrated: boolean;
        readonly calibrationRecord: GateCalibrationRecord | null;
      }>(daemon.url, daemon.token, 'calibration.reload', {});
      expect(reloadedFailed.ok).toBe(true);
      expect(reloadedFailed.result?.calibrated).toBe(false);
      expect(reloadedFailed.result?.calibrationRecord).toBeNull();

      // 5. Auth boundary: non-admin device and peer are denied; admin device allowed
      const nonAdminDevice = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'NonAdmin',
        principalId: 'cal-nonadmin',
        scopes: ['session:read', 'session:write'],
      });
      const adminDevice = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'AdminDevice',
        principalId: 'cal-admin',
        scopes: ['admin'],
      });
      const peerToken = await createPeerToken(daemon.url, daemon.token, 'Cal Peer');

      const deniedNonAdmin = await callRpc(daemon.url, nonAdminDevice.bearerToken, 'calibration.reload', {});
      expect(deniedNonAdmin.ok).toBe(false);
      expect(deniedNonAdmin.message ?? '').toMatch(/admin/i);

      const deniedPeer = await callRpc(daemon.url, peerToken, 'calibration.reload', {});
      expect(deniedPeer.ok).toBe(false);
      expect(deniedPeer.message ?? '').toMatch(/peer link.*not permitted|admin/i);

      const allowedAdmin = await callRpc<{ readonly ok: boolean }>(daemon.url, adminDevice.bearerToken, 'calibration.reload', {});
      expect(allowedAdmin.ok).toBe(true);
      expect(allowedAdmin.result?.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('phone.commands.list and phone.result enforce device isolation, redaction, expiration, awaitResult wakeup, and auth boundaries', async () => {
    const dir = makeTempDir('gv-rpc-phone-');
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    let fakeNow = Date.now();
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      now: () => fakeNow,
    });
    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);

      // Seed a secret value so we prove phone.result redacts vault secrets in output & error
      const secretMarker = 'vault-phone-redaction-sentinel-7741';
      expect((await callRpc(daemon.url, daemon.token, 'secrets.set', { key: 'OPENAI_API_KEY', value: secretMarker })).ok).toBe(true);

      const phoneA = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'Phone A',
        principalId: 'phone-a',
        scopes: ['session:read', 'session:write'],
      });
      const phoneB = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'Phone B',
        principalId: 'phone-b',
        scopes: ['session:read', 'session:write'],
      });
      const phoneReadOnly = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'Phone RO',
        principalId: 'phone-ro',
        scopes: ['session:read'],
      });
      const peerToken = await createPeerToken(daemon.url, daemon.token, 'Phone Peer');

      // 1. Dispatch awaiting command to phoneA, plus non-awaiting commands to phoneB & phoneA (for expiry)
      const awaitDispatchP = callRpc<{
        readonly dispatched: boolean;
        readonly commandId: string;
        readonly ok: boolean;
        readonly output?: { readonly text?: string };
      }>(daemon.url, daemon.token, 'phone.dispatch', {
        deviceId: phoneA.deviceId,
        command: 'clipboard',
        args: { purpose: 'verify' },
        timeoutMs: 10_000,
        awaitResult: true,
      });

      const pendingListForA = await callRpc<{ readonly commands: StoredPhoneCommand[] }>(
        daemon.url,
        phoneA.bearerToken,
        'phone.commands.list',
        { status: 'pending' },
      );
      expect(pendingListForA.ok).toBe(true);
      expect(pendingListForA.result?.commands.length).toBe(1);
      const cmdAId = pendingListForA.result!.commands[0]!.commandId;

      const dispatchB = await callRpc<{ readonly commandId: string }>(daemon.url, daemon.token, 'phone.dispatch', {
        deviceId: phoneB.deviceId,
        command: 'camera',
        timeoutMs: 10_000,
      });
      expect(dispatchB.ok).toBe(true);
      const cmdBId = dispatchB.result!.commandId;

      const dispatchExpire = await callRpc<{ readonly commandId: string }>(daemon.url, daemon.token, 'phone.dispatch', {
        deviceId: phoneA.deviceId,
        command: 'location',
        timeoutMs: 500,
      });
      expect(dispatchExpire.ok).toBe(true);
      const cmdExpireId = dispatchExpire.result!.commandId;

      // 2. phone.commands.list isolation:
      //    - Owner sees all 3 commands, can filter by deviceId and limit
      const ownerAll = await callRpc<{ readonly commands: StoredPhoneCommand[] }>(
        daemon.url,
        daemon.token,
        'phone.commands.list',
        {},
      );
      expect(ownerAll.ok).toBe(true);
      expect(ownerAll.result?.commands.length).toBe(3);

      const ownerLimited = await callRpc<{ readonly commands: StoredPhoneCommand[] }>(
        daemon.url,
        daemon.token,
        'phone.commands.list',
        { limit: 1 },
      );
      expect(ownerLimited.ok).toBe(true);
      expect(ownerLimited.result?.commands.length).toBe(1);

      const ownerOnlyB = await callRpc<{ readonly commands: StoredPhoneCommand[] }>(
        daemon.url,
        daemon.token,
        'phone.commands.list',
        { deviceId: phoneB.deviceId },
      );
      expect(ownerOnlyB.ok).toBe(true);
      expect(ownerOnlyB.result?.commands.map((c) => c.commandId)).toEqual([cmdBId]);

      //    - Paired device A trying to query phoneB's deviceId is clamped to phoneA's own commands only!
      const crossDeviceList = await callRpc<{ readonly commands: StoredPhoneCommand[] }>(
        daemon.url,
        phoneA.bearerToken,
        'phone.commands.list',
        { deviceId: phoneB.deviceId },
      );
      expect(crossDeviceList.ok).toBe(true);
      expect(crossDeviceList.result?.commands.every((c) => c.deviceId === phoneA.deviceId)).toBe(true);
      expect(crossDeviceList.result?.commands.some((c) => c.commandId === cmdBId)).toBe(false);

      //    - Schema validation errors on phone.commands.list
      expect((await callRpc(daemon.url, daemon.token, 'phone.commands.list', { status: 'bogus' })).ok).toBe(false);
      expect((await callRpc(daemon.url, daemon.token, 'phone.commands.list', { limit: 0 })).ok).toBe(false);
      expect((await callRpc(daemon.url, daemon.token, 'phone.commands.list', { limit: 500 })).ok).toBe(false);

      // 3. phone.result cross-device & auth enforcement BEFORE resolving cmdAId
      const crossDeviceReport = await callRpc(daemon.url, phoneB.bearerToken, 'phone.result', {
        commandId: cmdAId,
        ok: true,
        output: { hijacked: true },
      });
      expect(crossDeviceReport.ok).toBe(false);
      expect(crossDeviceReport.message ?? '').toMatch(/Forbidden/i);

      const spoofedDeviceId = await callRpc(daemon.url, phoneA.bearerToken, 'phone.result', {
        commandId: cmdAId,
        ok: true,
        deviceId: phoneB.deviceId,
      });
      expect(spoofedDeviceId.ok).toBe(false);
      expect(spoofedDeviceId.message ?? '').toMatch(/Forbidden/i);

      const readOnlyReport = await callRpc(daemon.url, phoneReadOnly.bearerToken, 'phone.result', {
        commandId: cmdAId,
        ok: true,
      });
      expect(readOnlyReport.ok).toBe(false);
      expect(readOnlyReport.message ?? '').toMatch(/session:write/i);

      const peerReport = await callRpc(daemon.url, peerToken, 'phone.result', {
        commandId: cmdAId,
        ok: true,
      });
      expect(peerReport.ok).toBe(false);
      expect(peerReport.message ?? '').toMatch(/Peer link|Forbidden/i);

      const peerList = await callRpc(daemon.url, peerToken, 'phone.commands.list', {});
      expect(peerList.ok).toBe(false);
      expect(peerList.message ?? '').toMatch(/Peer link/i);

      // 4. phone.result happy path on phoneA: wakes awaiting phone.dispatch & redacts secret in output
      const reportA = await callRpc<{
        readonly ok: boolean;
        readonly resolved: boolean;
        readonly result: { readonly commandId: string; readonly ok: boolean; readonly output?: { readonly text?: string } };
      }>(daemon.url, phoneA.bearerToken, 'phone.result', {
        commandId: cmdAId,
        ok: true,
        output: { text: `copied ${secretMarker}` },
      });
      expect(reportA.ok).toBe(true);
      expect(reportA.result?.resolved).toBe(true);
      expect(reportA.result?.result.output?.text).not.toContain(secretMarker);

      const awaitedRes = await awaitDispatchP;
      expect(awaitedRes.ok).toBe(true);
      expect(awaitedRes.result?.ok).toBe(true);
      expect(awaitedRes.result?.commandId).toBe(cmdAId);
      expect(awaitedRes.result?.output?.text).not.toContain(secretMarker);

      // 5. Duplicate phone.result on already-completed command is refused; unknown commandId is refused
      const duplicateReport = await callRpc(daemon.url, phoneA.bearerToken, 'phone.result', {
        commandId: cmdAId,
        ok: false,
        error: 'overwrite attempt',
      });
      expect(duplicateReport.ok).toBe(false);
      expect(duplicateReport.message ?? '').toMatch(/already completed/i);

      const unknownReport = await callRpc(daemon.url, daemon.token, 'phone.result', {
        commandId: 'phcmd_does_not_exist',
        ok: true,
      });
      expect(unknownReport.ok).toBe(false);
      expect(unknownReport.message ?? '').toMatch(/Unknown phone command/i);

      // Schema validation on phone.result
      expect((await callRpc(daemon.url, daemon.token, 'phone.result', { commandId: '', ok: true })).ok).toBe(false);
      expect((await callRpc(daemon.url, daemon.token, 'phone.result', { commandId: cmdBId })).ok).toBe(false);

      // 6. phone.result failure path on phoneB: records failed status and redacts secret in error
      const reportB = await callRpc<{
        readonly ok: boolean;
        readonly result: { readonly ok: boolean; readonly error?: string };
      }>(daemon.url, phoneB.bearerToken, 'phone.result', {
        commandId: cmdBId,
        ok: false,
        error: `camera denied with ${secretMarker}`,
      });
      expect(reportB.ok).toBe(true);
      expect(reportB.result?.result.ok).toBe(false);
      expect(reportB.result?.result.error).not.toContain(secretMarker);

      // 7. Advance deterministic clock past cmdExpireId TTL (500ms) -> phone.commands.list prunes to 'expired'
      fakeNow += 2_000;
      const completedList = await callRpc<{ readonly commands: StoredPhoneCommand[] }>(
        daemon.url,
        daemon.token,
        'phone.commands.list',
        { status: 'completed' },
      );
      expect(completedList.ok).toBe(true);
      expect(completedList.result?.commands.map((c) => c.commandId)).toEqual([cmdAId]);

      const failedList = await callRpc<{ readonly commands: StoredPhoneCommand[] }>(
        daemon.url,
        daemon.token,
        'phone.commands.list',
        { status: 'failed' },
      );
      expect(failedList.ok).toBe(true);
      expect(failedList.result?.commands.map((c) => c.commandId)).toEqual([cmdBId]);

      const expiredList = await callRpc<{ readonly commands: StoredPhoneCommand[] }>(
        daemon.url,
        daemon.token,
        'phone.commands.list',
        { status: 'expired' },
      );
      expect(expiredList.ok).toBe(true);
      expect(expiredList.result?.commands.map((c) => c.commandId)).toEqual([cmdExpireId]);

      // Session-scoped continuation token is denied on both phone.commands.list and phone.result
      const proj = await callRpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'PhoneProj',
        path: wsDir,
      });
      const sess = await callRpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'PhoneSess',
      });
      const scopedListTok = await mintSessionScopedContinuationToken(
        daemon.url,
        daemon.token,
        phoneA.deviceId,
        sess.result!.id,
      );
      const scopedResultTok = await mintSessionScopedContinuationToken(
        daemon.url,
        daemon.token,
        phoneA.deviceId,
        sess.result!.id,
      );
      expect((await callRpc(daemon.url, scopedListTok, 'phone.commands.list', {})).ok).toBe(false);
      expect((await callRpc(daemon.url, scopedResultTok, 'phone.result', { commandId: cmdAId, ok: true })).ok).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('providers.contextWindows.setOverride sets/persists/clears overrides, validates bounds, and enforces admin auth', async () => {
    const dir = makeTempDir('gv-rpc-cw-');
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
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);

      // 1. Set explicit override for a model
      const setRes = await callRpc<{
        readonly ok: boolean;
        readonly resolved: { readonly tokens: number; readonly provenance: string; readonly origin: string };
      }>(daemon.url, daemon.token, 'providers.contextWindows.setOverride', {
        model: 'openai/gpt-4.1',
        tokens: 64_000,
      });
      expect(setRes.ok).toBe(true);
      expect(setRes.result?.ok).toBe(true);
      expect(setRes.result?.resolved.tokens).toBe(64_000);
      expect(setRes.result?.resolved.provenance).toBe('configured_cap');

      // Verify providers.contextWindows reflects the override AND it persisted to disk
      const readRes = await callRpc<{
        readonly resolved?: { readonly tokens: number; readonly provenance: string };
        readonly registry: { readonly overrides: Readonly<Record<string, number>> };
      }>(daemon.url, daemon.token, 'providers.contextWindows', { model: 'openai/gpt-4.1' });
      expect(readRes.ok).toBe(true);
      expect(readRes.result?.resolved?.tokens).toBe(64_000);
      expect(readRes.result?.registry.overrides['openai/gpt-4.1']).toBe(64_000);

      const overridesFile = join(dataDir, 'context-window-overrides.json');
      expect(existsSync(overridesFile)).toBe(true);
      const persistedJson = JSON.parse(readFileSync(overridesFile, 'utf8')) as {
        readonly overrides: Record<string, number>;
      };
      expect(persistedJson.overrides['openai/gpt-4.1']).toBe(64_000);

      // 2. Clear override with tokens: null -> reverts provenance away from configured_cap
      const clearRes = await callRpc<{
        readonly ok: boolean;
        readonly resolved: { readonly tokens: number; readonly provenance: string };
      }>(daemon.url, daemon.token, 'providers.contextWindows.setOverride', {
        model: 'openai/gpt-4.1',
        tokens: null,
      });
      expect(clearRes.ok).toBe(true);
      expect(clearRes.result?.resolved.provenance).not.toBe('configured_cap');

      const afterClear = await callRpc<{
        readonly registry: { readonly overrides: Readonly<Record<string, number>> };
      }>(daemon.url, daemon.token, 'providers.contextWindows', {});
      expect(afterClear.ok).toBe(true);
      expect(afterClear.result?.registry.overrides['openai/gpt-4.1']).toBeUndefined();

      // 3. Validation errors (schema + bounds)
      expect(
        (await callRpc(daemon.url, daemon.token, 'providers.contextWindows.setOverride', { model: '', tokens: 16_000 })).ok,
      ).toBe(false);
      expect(
        (await callRpc(daemon.url, daemon.token, 'providers.contextWindows.setOverride', { model: 'openai/gpt-4.1', tokens: 16_000.5 })).ok,
      ).toBe(false);
      const tooLow = await callRpc(daemon.url, daemon.token, 'providers.contextWindows.setOverride', {
        model: 'openai/gpt-4.1',
        tokens: 512,
      });
      expect(tooLow.ok).toBe(false);
      expect(tooLow.message ?? '').toMatch(/between/i);
      const tooHigh = await callRpc(daemon.url, daemon.token, 'providers.contextWindows.setOverride', {
        model: 'openai/gpt-4.1',
        tokens: 20_000_000,
      });
      expect(tooHigh.ok).toBe(false);
      expect(tooHigh.message ?? '').toMatch(/between/i);

      // 4. Auth boundary: non-admin device and peer denied; admin device allowed
      const nonAdminDevice = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'CW NonAdmin',
        principalId: 'cw-nonadmin',
        scopes: ['session:read', 'session:write'],
      });
      const adminDevice = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'CW Admin',
        principalId: 'cw-admin',
        scopes: ['admin'],
      });
      const peerToken = await createPeerToken(daemon.url, daemon.token, 'CW Peer');

      const deniedNonAdmin = await callRpc(daemon.url, nonAdminDevice.bearerToken, 'providers.contextWindows.setOverride', {
        model: 'openai/gpt-4.1',
        tokens: 32_000,
      });
      expect(deniedNonAdmin.ok).toBe(false);
      expect(deniedNonAdmin.message ?? '').toMatch(/admin/i);

      const deniedPeer = await callRpc(daemon.url, peerToken, 'providers.contextWindows.setOverride', {
        model: 'openai/gpt-4.1',
        tokens: 32_000,
      });
      expect(deniedPeer.ok).toBe(false);
      expect(deniedPeer.message ?? '').toMatch(/peer link.*not permitted|admin/i);

      const allowedAdmin = await callRpc<{ readonly ok: boolean }>(
        daemon.url,
        adminDevice.bearerToken,
        'providers.contextWindows.setOverride',
        { model: 'openai/gpt-4.1', tokens: 32_000 },
      );
      expect(allowedAdmin.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('daemon enforces auth boundaries and self-port protection for preview.* and github.* RPCs', async () => {
    const dir = makeTempDir('gv-rpc-prev-gh-');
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
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);

      const readOnlyDevice = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'ReadOnly',
        principalId: 'prev-ro',
        scopes: ['session:read'],
      });
      const readWriteDevice = await pairDevice(daemon.url, daemon.token, {
        deviceName: 'ReadWrite',
        principalId: 'prev-rw',
        scopes: ['session:read', 'session:write'],
      });
      const peerToken = await createPeerToken(daemon.url, daemon.token, 'Preview Peer');

      // 1. preview.register rejects daemon's own served port, accepts loopback dev port, visible in preview.list, removable via preview.remove
      const selfPortRes = await callRpc(daemon.url, daemon.token, 'preview.register', {
        url: `http://127.0.0.1:${daemon.port}`,
        port: daemon.port,
        title: 'Daemon Self',
      });
      expect(selfPortRes.ok).toBe(false);
      expect(selfPortRes.message ?? '').toMatch(/daemon's own port/i);

      const previewPort = daemon.port === 5173 ? 5174 : 5173;
      const registered = await callRpc<PreviewTargetRecord>(daemon.url, daemon.token, 'preview.register', {
        url: `http://127.0.0.1:${previewPort}`,
        port: previewPort,
        title: 'Local Vite',
      });
      expect(registered.ok).toBe(true);
      const targetId = registered.result!.id;

      // Owner and session:read device can call preview.list; peer cannot
      const ownerList = await callRpc<{ readonly targets: PreviewTargetRecord[] }>(daemon.url, daemon.token, 'preview.list', {});
      expect(ownerList.ok).toBe(true);
      expect(ownerList.result?.targets.some((t) => t.id === targetId)).toBe(true);

      const roList = await callRpc<{ readonly targets: PreviewTargetRecord[] }>(daemon.url, readOnlyDevice.bearerToken, 'preview.list', {});
      expect(roList.ok).toBe(true);
      expect(roList.result?.targets.some((t) => t.id === targetId)).toBe(true);

      const peerPreviewList = await callRpc(daemon.url, peerToken, 'preview.list', {});
      expect(peerPreviewList.ok).toBe(false);
      expect(peerPreviewList.message ?? '').toMatch(/Peer link/i);

      // Read-only device cannot call preview.register or preview.remove
      const roRegister = await callRpc(daemon.url, readOnlyDevice.bearerToken, 'preview.register', {
        url: 'http://127.0.0.1:3005',
        port: 3005,
        title: 'Denied',
      });
      expect(roRegister.ok).toBe(false);
      expect(roRegister.message ?? '').toMatch(/session:write/i);

      const roRemove = await callRpc(daemon.url, readOnlyDevice.bearerToken, 'preview.remove', { id: targetId });
      expect(roRemove.ok).toBe(false);
      expect(roRemove.message ?? '').toMatch(/session:write/i);

      // Owner removes preview target cleanly
      const removed = await callRpc<{ readonly removed: boolean; readonly targets: PreviewTargetRecord[] }>(
        daemon.url,
        daemon.token,
        'preview.remove',
        { id: targetId },
      );
      expect(removed.ok).toBe(true);
      expect(removed.result?.removed).toBe(true);
      expect(removed.result?.targets.some((t) => t.id === targetId)).toBe(false);

      // 2. github.* network RPCs deny devices lacking 'network' scope and peer principals
      for (const [method, params] of [
        ['github.issues.list', { owner: 'octo', repo: 'app' }],
        ['github.issues.create', { owner: 'octo', repo: 'app', title: 'Test' }],
        ['github.pr.comment', { owner: 'octo', repo: 'app', number: 1, body: 'hi' }],
        ['github.pr.review', { owner: 'octo', repo: 'app', number: 1, body: 'ok', event: 'COMMENT' }],
        ['github.push', { cwd: dir, remote: 'origin', branch: 'main' }],
      ] as const) {
        const deniedRw = await callRpc(daemon.url, readWriteDevice.bearerToken, method, params);
        expect(deniedRw.ok).toBe(false);
        expect(deniedRw.message ?? '').toMatch(/network/i);

        const deniedPeer = await callRpc(daemon.url, peerToken, method, params);
        expect(deniedPeer.ok).toBe(false);
        expect(deniedPeer.message ?? '').toMatch(/peer link.*not permitted|network/i);
      }
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
