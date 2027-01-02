import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAY_ONLY, type PreviewTargetRecord } from '@goodvibes/contracts';
import { NativeAgentDriver } from '@goodvibes/driver-native';
import { gateRegistry, resolveGateCalibrationPath, type GateCalibrationRecord } from '@goodvibes/policy';
import { NO_END, PhoneCommandStore } from './phone-command-store.ts';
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
  test('cache.metrics returns live prompt-cache telemetry and enforces read/peer auth boundaries', async () => {
    const dir = makeTempDir('gv-rpc-cache-');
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

      // 3. Principal boundaries: session:read device allowed; write-only device and peer denied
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

      expect((await callRpc(daemon.url, readDevice.bearerToken, 'cache.metrics', {})).ok).toBe(true);

      const deniedWriteOnly = await callRpc(daemon.url, writeOnlyDevice.bearerToken, 'cache.metrics', {});
      expect(deniedWriteOnly.ok).toBe(false);
      expect(deniedWriteOnly.message ?? '').toMatch(/may only do what it was paired for/);

      const deniedPeer = await callRpc(daemon.url, peerToken, 'cache.metrics', {});
      expect(deniedPeer.ok).toBe(false);
      expect(deniedPeer.message ?? '').toBe(MAY_ONLY.ofOtherComputer);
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

      // 1. Without a decision model, calibration.reload reports unconfigured cleanly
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
      writeFileSync(resolveGateCalibrationPath(dataDir), JSON.stringify(makeCalibrationRecord(endpoint, model, true)), 'utf8');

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

      // 4. Overwrite with a failed calibration record (passed: false) -> it is shown, but doesn't count as calibrated
      writeFileSync(resolveGateCalibrationPath(dataDir), JSON.stringify(makeCalibrationRecord(endpoint, model, false)), 'utf8');
      const reloadedFailed = await callRpc<{
        readonly ok: boolean;
        readonly calibrated: boolean;
        readonly calibrationRecord: GateCalibrationRecord | null;
      }>(daemon.url, daemon.token, 'calibration.reload', {});
      expect(reloadedFailed.ok).toBe(true);
      expect(reloadedFailed.result?.calibrated).toBe(false);
      expect(reloadedFailed.result?.calibrationRecord?.passed).toBe(false);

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
      expect(deniedNonAdmin.message ?? '').toMatch(/may only do what it was paired for/);

      const deniedPeer = await callRpc(daemon.url, peerToken, 'calibration.reload', {});
      expect(deniedPeer.ok).toBe(false);
      expect(deniedPeer.message ?? '').toBe(MAY_ONLY.ofOtherComputer);

      const allowedAdmin = await callRpc<{ readonly ok: boolean }>(daemon.url, adminDevice.bearerToken, 'calibration.reload', {});
      expect(allowedAdmin.ok).toBe(true);
      expect(allowedAdmin.result?.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('phone.pendingCommands and phone.commandResult enforce device isolation and auth boundaries', async () => {
    const dir = makeTempDir('gv-rpc-phone-');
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

      const asked = new PhoneCommandStore(daemon.sink.db);
      const ask = (deviceId: string, command: string): string =>
        asked.insertPending({ commandId: `phcmd_${command}`, deviceId, command, issuedAtMs: Date.now(), expiresAtMs: NO_END }).commandId;
      const cmdAId = ask(phoneA.deviceId, 'clipboard');
      const cmdBId = ask(phoneB.deviceId, 'camera');

      // 1. The owner sees both, or those of one device. Phone A gets its own, also when it asks for those of phone B.
      const pending = async (token: string, params: { readonly deviceId?: string }): Promise<readonly string[] | undefined> =>
        (await callRpc<{ readonly commands: readonly { readonly commandId: string }[] }>(daemon.url, token, 'phone.pendingCommands', params))
          .result?.commands.map((command) => command.commandId);
      expect(new Set(await pending(daemon.token, {}))).toEqual(new Set([cmdAId, cmdBId]));
      expect(await pending(daemon.token, { deviceId: phoneB.deviceId })).toEqual([cmdBId]);
      expect(await pending(phoneA.bearerToken, { deviceId: phoneB.deviceId })).toEqual([cmdAId]);

      // 2. Cross-device & auth enforcement BEFORE phone A answers
      const crossDeviceReport = await callRpc(daemon.url, phoneB.bearerToken, 'phone.commandResult', {
        commandId: cmdAId,
        ok: true,
        output: { hijacked: true },
      });
      expect(crossDeviceReport.ok).toBe(false);
      expect(crossDeviceReport.message ?? '').toBe('Another device was asked for this.');

      const spoofedDeviceId = await callRpc(daemon.url, phoneA.bearerToken, 'phone.commandResult', {
        commandId: cmdAId,
        ok: true,
        deviceId: phoneB.deviceId,
      });
      expect(spoofedDeviceId.ok).toBe(false);
      expect(spoofedDeviceId.message ?? '').toBe('Another device was asked for this.');

      const readOnlyReport = await callRpc(daemon.url, phoneReadOnly.bearerToken, 'phone.commandResult', {
        commandId: cmdAId,
        ok: true,
      });
      expect(readOnlyReport.ok).toBe(false);
      expect(readOnlyReport.message ?? '').toMatch(/may only read/);

      const peerReport = await callRpc(daemon.url, peerToken, 'phone.commandResult', {
        commandId: cmdAId,
        ok: true,
      });
      expect(peerReport.ok).toBe(false);
      expect(peerReport.message ?? '').toBe(MAY_ONLY.ofOtherComputer);

      const peerList = await callRpc(daemon.url, peerToken, 'phone.pendingCommands', {});
      expect(peerList.ok).toBe(false);
      expect(peerList.message ?? '').toBe(MAY_ONLY.ofOtherComputer);

      // 3. Happy path on phoneA hands the output on as it is
      const output = { text: `copied ${secretMarker}` };
      const reportA = await callRpc(daemon.url, phoneA.bearerToken, 'phone.commandResult', { commandId: cmdAId, ok: true, output });
      expect(reportA.ok).toBe(true);
      expect(asked.get(cmdAId)).toMatchObject({ status: 'completed', result: output });

      // 4. A second answer is refused; unknown commandId is refused
      const duplicateReport = await callRpc(daemon.url, phoneA.bearerToken, 'phone.commandResult', {
        commandId: cmdAId,
        ok: false,
        error: 'overwrite attempt',
      });
      expect(duplicateReport.ok).toBe(false);
      expect(duplicateReport.message ?? '').toMatch(/has an answer to this already/);

      const unknownReport = await callRpc(daemon.url, daemon.token, 'phone.commandResult', {
        commandId: 'phcmd_does_not_exist',
        ok: true,
      });
      expect(unknownReport.ok).toBe(false);
      expect(unknownReport.message ?? '').toMatch(/no longer waits for this answer/);

      // Schema validation
      expect((await callRpc(daemon.url, daemon.token, 'phone.commandResult', { commandId: '', ok: true })).ok).toBe(false);
      expect((await callRpc(daemon.url, daemon.token, 'phone.commandResult', { commandId: cmdBId })).ok).toBe(false);

      // 5. Failure path on phoneB
      const reportB = await callRpc(daemon.url, phoneB.bearerToken, 'phone.commandResult', {
        commandId: cmdBId,
        ok: false,
        error: 'camera denied',
      });
      expect(reportB.ok).toBe(true);
      expect(asked.get(cmdBId)).toMatchObject({ status: 'failed', error: 'camera denied' });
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
      expect(deniedNonAdmin.message ?? '').toMatch(/may only do what it was paired for/);

      const deniedPeer = await callRpc(daemon.url, peerToken, 'providers.contextWindows.setOverride', {
        model: 'openai/gpt-4.1',
        tokens: 32_000,
      });
      expect(deniedPeer.ok).toBe(false);
      expect(deniedPeer.message ?? '').toBe(MAY_ONLY.ofOtherComputer);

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
      expect(peerPreviewList.message ?? '').toBe(MAY_ONLY.ofOtherComputer);

      // Read-only device cannot call preview.register or preview.remove
      const roRegister = await callRpc(daemon.url, readOnlyDevice.bearerToken, 'preview.register', {
        url: 'http://127.0.0.1:3005',
        port: 3005,
        title: 'Denied',
      });
      expect(roRegister.ok).toBe(false);
      expect(roRegister.message ?? '').toMatch(/may only read/);

      const roRemove = await callRpc(daemon.url, readOnlyDevice.bearerToken, 'preview.remove', { id: targetId });
      expect(roRemove.ok).toBe(false);
      expect(roRemove.message ?? '').toMatch(/may only read/);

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
        expect(deniedRw.message ?? '').toMatch(/may only do what it was paired for/);

        const deniedPeer = await callRpc(daemon.url, peerToken, method, params);
        expect(deniedPeer.ok).toBe(false);
        expect(deniedPeer.message ?? '').toBe(MAY_ONLY.ofOtherComputer);
      }
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
