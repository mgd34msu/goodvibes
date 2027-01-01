import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineModule, type DriverId } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import { ManagedPolicyError, type ManagedPolicy } from '@goodvibes/policy';
import type { MasterKeyStorageStatus } from '@goodvibes/secrets';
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

function createStubDriver(id: DriverId): AgentDriver {
  return {
    id,
    displayName: `Stub ${id}`,
    capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
    async probeStatus() {
      return {
        id,
        displayName: `Stub ${id}`,
        installed: true,
        authenticated: true,
        models: ['openai/gpt-5'],
        capabilities: this.capabilities,
      };
    },
    async startSession(opts) {
      return {
        driverId: id,
        sessionId: opts.sessionId,
        async sendTurn() {
          return { content: `ok:${id}`, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

interface DaemonStatusPayload {
  readonly ok: boolean;
  readonly version: string;
  readonly cursor: number;
  readonly managedPolicy: {
    readonly organization: string;
    readonly supportUrl?: string;
    readonly limits?: ManagedPolicy['limits'];
  } | null;
  readonly allowThirdPartyPlugins: boolean;
  readonly vaultKeyStorage: MasterKeyStorageStatus;
}

describe('ManagedPolicy fail-closed wiring, containment propagation, and 1Password vault integration', () => {
  test('aborts startDaemon() fail-closed when managed policy file is malformed JSON or has unknown keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-managed-failclosed-'));
    try {
      const malformedPath = join(dir, 'malformed-policy.json');
      writeFileSync(malformedPath, '{ "schemaVersion": 1, broken json', 'utf8');

      let malformedErr: unknown;
      try {
        await startDaemon({
          port: 0,
          dataDir: join(dir, 'data-malformed'),
          dbPath: ':memory:',
          writeDiscoveryFile: false,
          managedPolicyPath: malformedPath,
        });
      } catch (err) {
        malformedErr = err;
      }
      expect(malformedErr).toBeInstanceOf(ManagedPolicyError);
      expect((malformedErr as ManagedPolicyError).code).toBe('MALFORMED_JSON');

      const unknownKeyPath = join(dir, 'unknown-key-policy.json');
      writeFileSync(
        unknownKeyPath,
        JSON.stringify({
          schemaVersion: 1,
          organization: 'Acme Corp',
          limits: {
            maxPermissionMode: 'ask',
            futureRestrictiveFlag: true,
          },
        }),
        'utf8',
      );

      let unknownErr: unknown;
      try {
        await startDaemon({
          port: 0,
          dataDir: join(dir, 'data-unknown'),
          dbPath: ':memory:',
          writeDiscoveryFile: false,
          managedPolicyPath: unknownKeyPath,
        });
      } catch (err) {
        unknownErr = err;
      }
      expect(unknownErr).toBeInstanceOf(ManagedPolicyError);
      expect((unknownErr as ManagedPolicyError).code).toBe('SCHEMA_VALIDATION_FAILED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces allowRemoteAccess: false on non-loopback bind at startup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-managed-bind-'));
    try {
      const policy: ManagedPolicy = {
        schemaVersion: 1,
        organization: 'Acme Lockdown',
        limits: {
          allowRemoteAccess: false,
        },
      };
      await expect(
        startDaemon({
          host: '0.0.0.0',
          port: 0,
          dataDir: join(dir, 'data'),
          dbPath: ':memory:',
          writeDiscoveryFile: false,
          managedPolicy: policy,
        }),
      ).rejects.toThrow('The managed policy of this computer (Acme Lockdown) does not allow remote access.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('active ManagedPolicy enforces maxPermissionMode, allowedDrivers, allowLocalBrowser, allowRemoteAccess, allowThirdPartyPlugins, and surfaces status', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-managed-active-'));
    const dataDir = join(dir, 'data');
    const ws = join(dir, 'workspace');
    mkdirSync(ws, { recursive: true });
    const policyPath = join(dir, 'policy.json');
    const policyDoc: ManagedPolicy = {
      schemaVersion: 1,
      organization: 'Acme Security',
      supportUrl: 'https://it.acme.example/goodvibes',
      limits: {
        maxPermissionMode: 'ask',
        maxAutonomyLevel: 'low',
        allowedDrivers: ['native'],
        allowLocalBrowser: false,
        allowRemoteAccess: false,
        allowThirdPartyPlugins: false,
        requireOsContainment: true,
      },
      lockedSettings: {
        'plugins.catalog.requireSigned': true,
      },
    };
    writeFileSync(policyPath, JSON.stringify(policyDoc), 'utf8');

    const thirdPartyMod = defineModule({
      manifest: {
        id: 'plugin-third-party-demo',
        name: 'Third Party Demo',
        version: '1.0.0',
        kind: 'tool-pack',
        description: 'Demo third-party plugin',
        capabilities: [],
      },
      setup() {},
    });

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicyPath: policyPath,
      customDrivers: [createStubDriver('native'), createStubDriver('codex'), createStubDriver('claude-code')],
      optInCatalog: [
        {
          manifest: thirdPartyMod.manifest,
          create: () => thirdPartyMod,
        },
      ],
    });
    try {
      // 1. daemon.status and daemon.health surface managedPolicy + vaultKeyStorage (never lockedSettings or secret material)
      const statusRes = await callRpc<DaemonStatusPayload>(daemon.url, daemon.token, 'daemon.status');
      expect(statusRes.ok).toBe(true);
      expect(statusRes.result?.managedPolicy).toEqual({
        organization: 'Acme Security',
        supportUrl: 'https://it.acme.example/goodvibes',
        limits: policyDoc.limits,
      });
      expect('lockedSettings' in (statusRes.result?.managedPolicy ?? {})).toBe(false);
      expect(statusRes.result?.allowThirdPartyPlugins).toBe(false);
      expect(['keychain', 'file']).toContain(statusRes.result?.vaultKeyStorage.storage ?? '');
      expect(typeof statusRes.result?.vaultKeyStorage.hardened).toBe('boolean');

      const healthRes = await callRpc<DaemonStatusPayload>(daemon.url, daemon.token, 'daemon.health');
      expect(healthRes.ok).toBe(true);
      expect(healthRes.result?.managedPolicy?.organization).toBe('Acme Security');
      expect(healthRes.result?.vaultKeyStorage).toEqual(statusRes.result?.vaultKeyStorage);

      // 2. maxPermissionMode / maxAutonomyLevel clamped across RPCs and enforced in PolicyGate even if SQLite has 'yolo'
      const setModeRes = await callRpc<{ mode: string }>(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' });
      expect(setModeRes.ok).toBe(true);
      expect(setModeRes.result?.mode).toBe('ask');

      const setAutonomyRes = await callRpc<{ level: string; permissionMode: string }>(
        daemon.url,
        daemon.token,
        'autonomy.set',
        { level: 'yolo' },
      );
      expect(setAutonomyRes.ok).toBe(true);
      expect(setAutonomyRes.result?.level).toBe('low');
      expect(setAutonomyRes.result?.permissionMode).toBe('ask');

      // Force raw DB setting to yolo to prove PolicyGate clamps independently on every tool action
      daemon.sink.setSetting('permissions.mode', 'yolo');
      const proj = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Acme Repo',
        path: ws,
      });
      expect(proj.ok).toBe(true);
      const sess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Managed Native Session',
        driverId: 'native',
      });
      expect(sess.ok).toBe(true);

      // With requireOsContainment: true, sandboxed: false exec MUST be denied by PolicyGate
      const unsandboxedGate = await daemon.engine.gateToolAction({
        sessionId: sess.result!.id,
        turnId: 't-unsandboxed',
        callId: 'c-unsandboxed',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run echo',
        command: 'echo hi',
        sandboxed: false,
      });
      expect(unsandboxedGate.allowed).toBe(false);
      expect(unsandboxedGate.reason).toContain('only in the sandbox');

      // With sandboxed: true, PolicyGate still enforces maxPermissionMode: 'ask' (NOT yolo auto-allow)
      let approvalRequested = false;
      const unsub = daemon.sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          approvalRequested = true;
          daemon.engine.resolveApproval(env.event.approval.id, false, { reason: 'denied-in-test' });
        }
      });
      try {
        const clampedGate = await daemon.engine.gateToolAction({
          sessionId: sess.result!.id,
          turnId: 't-clamped',
          callId: 'c-clamped',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'Run ls',
          command: 'ls',
          sandboxed: true,
        });
        expect(approvalRequested).toBe(true);
        expect(clampedGate.allowed).toBe(false);
      } finally {
        unsub();
      }

      // 3. allowedDrivers blocks disallowed drivers in session.create, session.update, drivers.setDefault, drivers.setProvider, and turn.send
      const badCreate = await callRpc(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Disallowed Codex Session',
        driverId: 'codex',
      });
      expect(badCreate.ok).toBe(false);
      expect(badCreate.message ?? '').toMatch(/does not allow Codex\./);

      const badUpdate = await callRpc(daemon.url, daemon.token, 'session.update', {
        sessionId: sess.result!.id,
        driverId: 'claude-code',
      });
      expect(badUpdate.ok).toBe(false);
      expect(badUpdate.message ?? '').toMatch(/does not allow Claude Code\./);

      const badDefault = await callRpc(daemon.url, daemon.token, 'drivers.setDefault', { driverId: 'codex' });
      expect(badDefault.ok).toBe(false);
      expect(badDefault.message ?? '').toMatch(/does not allow Codex\./);

      const badProvider = await callRpc(daemon.url, daemon.token, 'drivers.setProvider', {
        provider: 'openai',
        driverId: 'codex',
      });
      expect(badProvider.ok).toBe(false);
      expect(badProvider.message ?? '').toMatch(/does not allow Codex\./);

      // Pre-existing session with disallowed driver persisted in SQLite MUST be blocked on turn.send
      const legacySession = daemon.engine.createSession({
        projectId: proj.result!.id,
        title: 'Legacy Codex Session',
        driverId: 'codex',
      });
      const badTurn = await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: legacySession.id,
        content: 'hello',
      });
      expect(badTurn.ok).toBe(false);
      expect(badTurn.message ?? '').toMatch(/does not allow Codex\./);

      // 4. allowLocalBrowser: false blocks enabling mod-browser (via modules.setEnabled AND settings.set)
      const browserEnable = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-browser',
        enabled: true,
      });
      expect(browserEnable.ok).toBe(false);
      expect(browserEnable.message ?? '').toMatch(/does not allow the agent to use a browser/);

      const browserSetting = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'modules.enabled',
        value: ['mod-browser'],
      });
      expect(browserSetting.ok).toBe(false);
      expect(browserSetting.message ?? '').toMatch(/does not allow the agent to use a browser/);

      // 5. allowRemoteAccess: false blocks mod-remote-access, remote.relayEnabled, and /api/pair/redeem
      const remoteEnable = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      });
      expect(remoteEnable.ok).toBe(false);
      expect(remoteEnable.message ?? '').toMatch(/does not allow remote access\./);

      const relaySetting = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.relayEnabled',
        value: true,
      });
      expect(relaySetting.ok).toBe(false);
      expect(relaySetting.message ?? '').toMatch(/does not allow remote access\./);

      const pairResp = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'ABCD-1234', deviceName: 'Phone', principalId: 'p1' }),
      });
      expect(pairResp.status).toBe(403);
      const pairBody = (await pairResp.json()) as { ok: boolean; code?: string };
      expect(pairBody.ok).toBe(false);
      expect(pairBody.code).toBe('MANAGED_POLICY_DENIED');

      // 6. allowThirdPartyPlugins: false blocks enabling third-party opt-in module
      const pluginEnable = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'plugin-third-party-demo',
        enabled: true,
      });
      expect(pluginEnable.ok).toBe(false);
      expect(pluginEnable.message ?? '').toMatch(/does not allow any plugins\./);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('propagates isolateNetwork from PolicyDecision through SessionEngine.gateToolAction and codemode sub-tool execution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-isolate-net-'));
    const dataDir = join(dir, 'data');
    const ws = join(dir, 'workspace');
    mkdirSync(ws, { recursive: true });
    const daemon = await startDaemon({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: 'Acme Sandbox',
        limits: {
          requireOsContainment: true,
        },
      },
    });
    try {
      expect(daemon.engine.policy.requiresOsContainment()).toBe(true);
      daemon.engine.policy.setJevEvaluator({
        async evaluate() {
          return {
            verdict: 'allow',
            reason: 'Allowed offline command',
            isolateNetwork: true,
          };
        },
      });
      const proj = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Sandbox Proj',
        path: ws,
      });
      const sess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Isolate Net Session',
      });
      const gate = await daemon.engine.gateToolAction({
        sessionId: sess.result!.id,
        turnId: 't-iso',
        callId: 'c-iso',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run offline build',
        command: 'make build',
        sandboxed: true,
      });
      expect(gate.allowed).toBe(true);
      expect(gate.isolateNetwork).toBe(true);

      // Verify codemode sub-tool execution receives BOTH requireOsContainment: true AND isolateNetwork: true in ToolExecutionContext
      let observedCtx: { requireOsContainment?: boolean; isolateNetwork?: boolean } | undefined;
      const { z } = await import('zod');
      daemon.tools.register({
        name: 'probe_containment_exec',
        description: 'Probe ToolExecutionContext containment fields',
        riskClass: 'exec',
        inputSchema: z.object({ cmd: z.string() }),
        describeActivity: (input: { readonly cmd: string }) => ({ label: 'probe', command: input.cmd }),
        async execute(_input, ctx) {
          observedCtx = {
            ...(ctx.requireOsContainment !== undefined ? { requireOsContainment: ctx.requireOsContainment } : {}),
            ...(ctx.isolateNetwork !== undefined ? { isolateNetwork: ctx.isolateNetwork } : {}),
          };
          return { ok: true, output: 'probed' };
        },
      });
      const codemodeTool = daemon.tools.get('codemode');
      expect(codemodeTool).toBeDefined();
      const cmOut = await codemodeTool!.execute(
        { code: `return await tools.probe_containment_exec({ cmd: 'make build' });` },
        {
          sessionId: sess.result!.id,
          workspaceRoot: ws,
          signal: new AbortController().signal,
          exposure: daemon.engine.policy.exposure,
        },
      );
      expect(cmOut.ok).toBe(true);
      expect(observedCtx).toEqual({
        requireOsContainment: true,
        isolateNetwork: true,
      });
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enabling secrets-1password registers op:// resolver on daemon EncryptedSecretsStore and unregisters on disable and daemon.stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-1p-wiring-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      // Disabled by default -> no `op` external ref resolver registered
      expect(daemon.secrets.hasExternalRefResolver('op')).toBe(false);

      // Enabling `secrets-1password` registers the `op` scheme on daemon's EncryptedSecretsStore
      const enableRes = await callRpc<{ ok: boolean; enabled: boolean }>(
        daemon.url,
        daemon.token,
        'modules.setEnabled',
        { moduleId: 'secrets-1password', enabled: true },
      );
      expect(enableRes.ok).toBe(true);
      expect(daemon.secrets.hasExternalRefResolver('op')).toBe(true);
      expect(daemon.secrets.listExternalRefSchemes()).toContain('op');

      // Disabling `secrets-1password` cleanly unregisters the `op` scheme
      const disableRes = await callRpc<{ ok: boolean; enabled: boolean }>(
        daemon.url,
        daemon.token,
        'modules.setEnabled',
        { moduleId: 'secrets-1password', enabled: false },
      );
      expect(disableRes.ok).toBe(true);
      expect(daemon.secrets.hasExternalRefResolver('op')).toBe(false);

      // Re-enable and verify daemon.stop() disposes both the module resolver AND EncryptedSecretsStore cleanly
      const reEnableRes = await callRpc<{ ok: boolean; enabled: boolean }>(
        daemon.url,
        daemon.token,
        'modules.setEnabled',
        { moduleId: 'secrets-1password', enabled: true },
      );
      expect(reEnableRes.ok).toBe(true);
      expect(daemon.secrets.hasExternalRefResolver('op')).toBe(true);

      let disposeCalled = false;
      const origDispose = daemon.secrets.dispose.bind(daemon.secrets);
      daemon.secrets.dispose = () => {
        disposeCalled = true;
        origDispose();
      };

      await daemon.stop();
      expect(disposeCalled).toBe(true);
      expect(daemon.secrets.hasExternalRefResolver('op')).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
