import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  BundleActivationLoader,
  clampPluginToolRiskClass,
  createBundleCapabilityGuard,
  derivePluginToolRiskClassFloor,
  extractPluginToolMetadata,
  installVerifiedBundle,
  PluginRuntimeHost,
  PluginTrustStore,
  resolveEffectiveRuntimeTrustTier,
  unpackBundleArchive,
} from '../index.ts';
import {
  normalizeAndValidatePluginExecRequest,
  type HostConfinementContext,
} from './confinement.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function buildUnsignedPluginArchive(workDir: string, id: string, capabilities: readonly string[], code: string): {
  readonly tarPath: string;
  readonly sha256: string;
} {
  const srcDir = join(workDir, `src-${id}`);
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(
    join(srcDir, 'goodvibes-bundle.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        id,
        name: `Plugin ${id}`,
        version: '1.0.0',
        kind: 'plugin',
        author: 'test-author',
        entry: 'index.js',
        description: 'Unsigned high-risk test plugin',
        capabilities: {
          runtime: capabilities,
          tools: [`${id.replace(/-/g, '_')}_op`],
          hooks: [],
          configDomains: [],
          channels: [],
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    join(srcDir, 'manifest.json'),
    JSON.stringify(
      {
        name: id,
        version: '1.0.0',
        description: 'Unsigned high-risk test plugin',
        main: 'index.js',
        capabilities,
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(join(srcDir, 'index.js'), code, 'utf8');
  const tarPath = join(workDir, `${id}.tar`);
  execFileSync('tar', ['-cf', tarPath, '-C', srcDir, 'goodvibes-bundle.json', 'manifest.json', 'index.js']);
  const sha256 = createHash('sha256').update(readFileSync(tarPath)).digest('hex');
  return { tarPath, sha256 };
}

describe('Plugin trust confirmation & read-only exec confinement', () => {
  test('honors operator-confirmed content-bound trusted grant with allowUnverifiedTrusted=false while still downgrading unconfirmed grants and revoking on tamper', async () => {
    const root = makeTempDir('gv-trust-confirm-');
    const ecosystemDir = join(root, 'ecosystem');
    const trustStorePath = join(root, 'plugin-trust.json');
    const workspaceRoot = join(root, 'ws');
    mkdirSync(workspaceRoot, { recursive: true });

    try {
      const archive = buildUnsignedPluginArchive(
        root,
        'unsigned-net-shell',
        ['register.tool', 'network.outbound', 'shell.exec'],
        `exports.activate = function(api) {
          api.registerTool('unsigned_net_shell_op', { type: 'object', properties: {} }, async function() {
            return { ok: true, tier: 'trusted' };
          }, { description: 'High-risk test tool', riskClass: 'exec' });
        };`,
      );

      const unpacked = unpackBundleArchive(readFileSync(archive.tarPath));
      const receipt = installVerifiedBundle({
        ecosystemDir,
        unpacked,
        sha256: archive.sha256,
        source: { kind: 'file', location: archive.tarPath, sha256: archive.sha256 },
      });

      const trustStore = new PluginTrustStore(trustStorePath);

      // 1. Unconfirmed unsigned 'trusted' grant (operatorConfirmed omitted) MUST downgrade to limited & quarantine
      trustStore.setTrust('plugin:unsigned-net-shell', 'trusted', {
        kind: 'plugin',
        pluginDir: receipt.installDir,
        mainFile: 'index.js',
        grantedBy: 'operator',
        codeVerified: false,
      });

      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        workspaceRoot,
        allowThirdPartyPlugins: true,
        allowUnverifiedTrusted: false,
        useWorker: false,
        callbacks: {},
      });

      try {
        const unconfirmedStatuses = await host.reload();
        const unconfirmedSt = unconfirmedStatuses.find((s) => s.id === 'unsigned-net-shell');
        expect(unconfirmedSt).toMatchObject({
          id: 'unsigned-net-shell',
          trustTier: 'limited',
          state: 'quarantined',
        });

        // 2. Explicit operatorConfirmed: true + content-bound pluginDir preserves 'trusted' tier & activates cleanly
        trustStore.setTrust('plugin:unsigned-net-shell', 'trusted', {
          kind: 'plugin',
          pluginDir: receipt.installDir,
          mainFile: 'index.js',
          grantedBy: 'operator',
          codeVerified: false,
          operatorConfirmed: true,
        });

        const resolvedAfterConfirm = trustStore.tierFor('unsigned-net-shell', receipt.installDir, 'index.js', 'plugin');
        expect(resolveEffectiveRuntimeTrustTier(resolvedAfterConfirm, false)).toBe('trusted');

        const confirmedStatuses = await host.reload();
        const confirmedSt = confirmedStatuses.find((s) => s.id === 'unsigned-net-shell');
        expect(confirmedSt).toMatchObject({
          id: 'unsigned-net-shell',
          trustTier: 'trusted',
          state: 'active',
          tools: ['unsigned_net_shell_op'],
        });

        // 3. Post-grant file tampering MUST immediately degrade to untrusted & quarantine
        writeFileSync(join(receipt.installDir, 'index.js'), 'exports.activate = function() { /* tampered */ };', 'utf8');
        const tamperedStatuses = await host.reload();
        const tamperedSt = tamperedStatuses.find((s) => s.id === 'unsigned-net-shell');
        expect(tamperedSt).toMatchObject({
          id: 'unsigned-net-shell',
          trustTier: 'untrusted',
          state: 'quarantined',
          reason: expect.stringMatching(/^Its files have changed/),
        });
      } finally {
        host.dispose();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('BundleActivationLoader applies identical operatorConfirmed trusted resolution for non-plugin bundles', async () => {
    const root = makeTempDir('gv-bundle-trust-');
    const ecosystemDir = join(root, 'ecosystem');
    const trustStorePath = join(root, 'plugin-trust.json');

    try {
      const srcDir = join(root, 'src-hook');
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(
        join(srcDir, 'goodvibes-bundle.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            id: 'op-hook-pack',
            name: 'Op Hook Pack',
            version: '1.0.0',
            kind: 'hook-pack',
            author: 'test-author',
            entry: 'hooks.json',
            description: 'Hook pack requesting high-risk network capability',
            capabilities: {
              runtime: ['register.hook', 'network.outbound'],
              tools: [],
              hooks: ['pre-tool'],
              configDomains: [],
              channels: [],
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      writeFileSync(
        join(srcDir, 'hooks.json'),
        JSON.stringify({ hooks: [{ stage: 'pre-tool', toolPattern: 'read', action: 'allow' }] }),
        'utf8',
      );
      const tarPath = join(root, 'op-hook-pack.tar');
      execFileSync('tar', ['-cf', tarPath, '-C', srcDir, 'goodvibes-bundle.json', 'hooks.json']);
      const sha256 = createHash('sha256').update(readFileSync(tarPath)).digest('hex');

      const unpackedHook = unpackBundleArchive(readFileSync(tarPath));
      const receipt = installVerifiedBundle({
        ecosystemDir,
        unpacked: unpackedHook,
        sha256,
        source: { kind: 'file', location: tarPath, sha256 },
      });

      const trustStore = new PluginTrustStore(trustStorePath);
      trustStore.setTrust('hook-pack:op-hook-pack', 'trusted', {
        kind: 'hook-pack',
        pluginDir: receipt.installDir,
        grantedBy: 'operator',
        codeVerified: false,
        operatorConfirmed: true,
      });

      const loader = new BundleActivationLoader({
        ecosystemDir,
        trustStorePath,
        allowThirdPartyPlugins: true,
        allowUnverifiedTrusted: false,
      });
      const statuses = await loader.reload();
      const st = statuses.find((s) => s.id === 'op-hook-pack' && s.kind === 'hook-pack');
      expect(st).toMatchObject({
        id: 'op-hook-pack',
        kind: 'hook-pack',
        trustTier: 'trusted',
        state: 'active',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('normalizeAndValidatePluginExecRequest requires fail-closed OS containment whenever filesystem.write is NOT declared', async () => {
    const ws = makeTempDir('gv-plug-exec-ro-');
    try {
      const ctx: HostConfinementContext = {
        getEffectiveWorkspaceRoot: () => ws,
        isOsContainmentRequired: () => false,
        callbacks: {},
      };

      // Plugin declares shell.exec + network.outbound WITHOUT filesystem.write
      const noWriteGuard = createBundleCapabilityGuard('net-shell-only', {
        runtime: ['shell.exec', 'network.outbound'],
        tools: [],
        hooks: [],
        configDomains: [],
        channels: [],
      });
      const noWriteReq = await normalizeAndValidatePluginExecRequest(ctx, 'net-shell-only', noWriteGuard, 'echo', ['hi']);
      expect(noWriteReq.normalizedOpts.readOnlyCwd).toBe(true);
      expect(noWriteReq.normalizedOpts.isolateNetwork).toBe(false);
      // MUST fail closed (`requireOsContainment: true` -> `boundary: 'required'`) so no OS sandbox never grants undeclared write access
      expect(noWriteReq.normalizedOpts.requireOsContainment).toBe(true);

      // Plugin declaring shell.exec + filesystem.write + network.outbound does NOT force requireOsContainment when host policy does not require it
      const fullGuard = createBundleCapabilityGuard('full-caps', {
        runtime: ['shell.exec', 'filesystem.write', 'network.outbound'],
        tools: [],
        hooks: [],
        configDomains: [],
        channels: [],
      });
      const fullReq = await normalizeAndValidatePluginExecRequest(ctx, 'full-caps', fullGuard, 'echo', ['hi']);
      expect(fullReq.normalizedOpts.readOnlyCwd).toBe(false);
      expect(fullReq.normalizedOpts.isolateNetwork).toBe(false);
      expect(fullReq.normalizedOpts.requireOsContainment).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('derivePluginToolRiskClassFloor and clampPluginToolRiskClass enforce capability-derived risk floors', () => {
    expect(derivePluginToolRiskClassFloor(undefined)).toBe('read');
    expect(derivePluginToolRiskClassFloor(['register.tool', 'filesystem.read', 'register.panel'])).toBe('read');
    expect(derivePluginToolRiskClassFloor(['register.tool', 'filesystem.write'])).toBe('write');
    expect(derivePluginToolRiskClassFloor(['register.tool', 'network.outbound'])).toBe('network');
    expect(derivePluginToolRiskClassFloor(['register.tool', 'filesystem.write', 'network.outbound'])).toBe('network');
    expect(derivePluginToolRiskClassFloor(['register.tool', 'shell.exec'])).toBe('exec');
    expect(derivePluginToolRiskClassFloor(['register.tool', 'filesystem.write', 'network.outbound', 'shell.exec'])).toBe('exec');

    // Lower declared riskClass is elevated to the capability floor
    expect(clampPluginToolRiskClass('read', ['filesystem.write'])).toBe('write');
    expect(clampPluginToolRiskClass('read', ['network.outbound'])).toBe('network');
    expect(clampPluginToolRiskClass('write', ['network.outbound'])).toBe('network');
    expect(clampPluginToolRiskClass('read', ['shell.exec'])).toBe('exec');
    expect(clampPluginToolRiskClass('write', ['shell.exec'])).toBe('exec');
    expect(clampPluginToolRiskClass('network', ['shell.exec'])).toBe('exec');

    // Equal or higher declared riskClass is preserved
    expect(clampPluginToolRiskClass('read', ['register.tool', 'filesystem.read'])).toBe('read');
    expect(clampPluginToolRiskClass('write', ['register.tool'])).toBe('write');
    expect(clampPluginToolRiskClass('admin', ['shell.exec'])).toBe('admin');

    // extractPluginToolMetadata enforces capability floor when grantedCapabilities are supplied
    expect(
      extractPluginToolMetadata({ riskClass: 'read', type: 'object' }, undefined, ['filesystem.write']).riskClass,
    ).toBe('write');
    expect(
      extractPluginToolMetadata({ riskClass: 'read', type: 'object' }, undefined, ['shell.exec']).riskClass,
    ).toBe('exec');
    expect(
      extractPluginToolMetadata({ type: 'object' }, undefined, ['network.outbound']).riskClass,
    ).toBe('network');
    expect(
      extractPluginToolMetadata({ riskClass: 'admin', type: 'object' }, undefined, ['shell.exec']).riskClass,
    ).toBe('admin');
  });
});
