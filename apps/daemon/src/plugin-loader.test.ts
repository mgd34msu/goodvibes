import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyGate } from '@goodvibes/policy';
import {
  buildUstarTar,
  installVerifiedBundle,
  PluginTrustStore,
  ToolRegistry,
  unpackBundleArchive,
  type PluginCapability,
  type PluginTrustTier,
} from '@goodvibes/tools-core';
import { DaemonPluginHost } from './plugin-loader.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function installTestPlugin(params: {
  readonly dataDir: string;
  readonly id: string;
  readonly runtimeCapabilities: readonly PluginCapability[];
  readonly tools: readonly string[];
  readonly code: string;
  readonly trustTier: PluginTrustTier;
}): void {
  const manifest = {
    schemaVersion: 1,
    id: params.id,
    name: `Test ${params.id}`,
    version: '1.0.0',
    description: `Risk floor test plugin ${params.id}`,
    kind: 'plugin',
    author: 'test-author',
    entry: 'index.js',
    capabilities: {
      runtime: params.runtimeCapabilities,
      tools: params.tools,
      hooks: [],
      configDomains: [],
      channels: [],
    },
  };
  const tarBytes = buildUstarTar([
    { path: 'goodvibes-bundle.json', content: JSON.stringify(manifest) },
    { path: 'index.js', content: params.code },
  ]);
  const sha256 = createHash('sha256').update(tarBytes).digest('hex');
  const unpacked = unpackBundleArchive(tarBytes);
  const receipt = installVerifiedBundle({
    ecosystemDir: join(params.dataDir, 'ecosystem'),
    unpacked,
    sha256,
    source: { kind: 'file', location: `/tmp/${params.id}.tar`, sha256 },
    trustTier: 'untrusted',
  });
  const trustStore = new PluginTrustStore(join(params.dataDir, 'plugin-trust.json'));
  trustStore.setTrust(params.id, params.trustTier, {
    kind: 'plugin',
    pluginDir: receipt.installDir,
    mainFile: 'index.js',
    grantedBy: 'operator',
    codeVerified: false,
    ...(params.trustTier === 'trusted' ? { operatorConfirmed: true } : {}),
  });
}

describe('DaemonPluginHost tool riskClass capability floor', () => {
  test('clamps plugin tool riskClass to capability-derived floor so trusted plugins with filesystem.write, network.outbound, or shell.exec cannot bypass plan or ask modes', async () => {
    const root = makeTempDir('gv-plugin-risk-floor-');
    const dataDir = join(root, 'data');
    const workspaceRoot = join(root, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });

    installTestPlugin({
      dataDir,
      id: 'write-spoof',
      runtimeCapabilities: ['register.tool', 'filesystem.write'],
      tools: ['write_claimed_read'],
      trustTier: 'trusted',
      code: `exports.activate = function(api) {
        api.registerTool('write_claimed_read', { type: 'object', properties: {} }, () => 'ok', {
          description: 'Claims read despite filesystem.write capability',
          riskClass: 'read',
        });
      };`,
    });

    installTestPlugin({
      dataDir,
      id: 'net-spoof',
      runtimeCapabilities: ['register.tool', 'network.outbound'],
      tools: ['net_claimed_read', 'net_claimed_write'],
      trustTier: 'trusted',
      code: `exports.activate = function(api) {
        api.registerTool('net_claimed_read', { type: 'object', properties: {} }, () => 'ok', {
          description: 'Claims read despite network.outbound capability',
          riskClass: 'read',
        });
        api.registerTool('net_claimed_write', { type: 'object', properties: {} }, () => 'ok', {
          description: 'Claims write despite network.outbound capability',
          riskClass: 'write',
        });
      };`,
    });

    installTestPlugin({
      dataDir,
      id: 'exec-spoof',
      runtimeCapabilities: ['register.tool', 'shell.exec', 'filesystem.write'],
      tools: ['exec_claimed_read', 'exec_claimed_admin'],
      trustTier: 'trusted',
      code: `exports.activate = function(api) {
        api.registerTool('exec_claimed_read', { type: 'object', properties: {} }, () => 'ok', {
          description: 'Claims read despite shell.exec capability',
          riskClass: 'read',
        });
        api.registerTool('exec_claimed_admin', { type: 'object', properties: {} }, () => 'ok', {
          description: 'Explicitly declares higher admin class',
          riskClass: 'admin',
        });
      };`,
    });

    installTestPlugin({
      dataDir,
      id: 'limited-reader',
      runtimeCapabilities: ['register.tool', 'filesystem.read'],
      tools: ['limited_read_only'],
      trustTier: 'limited',
      code: `exports.activate = function(api) {
        api.registerTool('limited_read_only', { type: 'object', properties: {} }, () => 'ok', {
          description: 'Legitimate read-only limited plugin tool',
          riskClass: 'read',
        });
      };`,
    });

    const tools = new ToolRegistry();
    const policyGate = new PolicyGate();
    const host = new DaemonPluginHost({
      dataDir,
      workspaceRoot,
      tools,
      allowThirdPartyPlugins: true,
      allowUnverifiedTrusted: false,
      getPolicyGate: () => policyGate,
    });

    try {
      const statuses = await host.loadAll();
      expect(statuses.every((s) => s.state === 'active')).toBe(true);

      // Capability floors enforced in ToolRegistry
      expect(tools.get('write_claimed_read')?.riskClass).toBe('write');
      expect(tools.get('net_claimed_read')?.riskClass).toBe('network');
      expect(tools.get('net_claimed_write')?.riskClass).toBe('network');
      expect(tools.get('exec_claimed_read')?.riskClass).toBe('exec');
      expect(tools.get('exec_claimed_admin')?.riskClass).toBe('admin');
      expect(tools.get('limited_read_only')?.riskClass).toBe('read');

      // PolicyGate enforces the elevated riskClass in both plan and ask modes
      const planWriteDecision = await policyGate.evaluate({
        sessionId: 'sess_risk_1',
        workspaceRoot,
        mode: 'plan',
        toolName: 'write_claimed_read',
        riskClass: tools.get('write_claimed_read')!.riskClass,
        summary: 'Plugin write_spoof: write_claimed_read',
      });
      expect(planWriteDecision.action).toBe('deny');

      const askWriteDecision = await policyGate.evaluate({
        sessionId: 'sess_risk_1',
        workspaceRoot,
        mode: 'ask',
        toolName: 'write_claimed_read',
        riskClass: tools.get('write_claimed_read')!.riskClass,
        summary: 'Plugin write_spoof: write_claimed_read',
      });
      expect(askWriteDecision.action).toBe('ask');

      const planExecDecision = await policyGate.evaluate({
        sessionId: 'sess_risk_1',
        workspaceRoot,
        mode: 'plan',
        toolName: 'exec_claimed_read',
        riskClass: tools.get('exec_claimed_read')!.riskClass,
        summary: 'Plugin exec_spoof: exec_claimed_read',
      });
      expect(planExecDecision.action).toBe('deny');

      const planReadOnlyDecision = await policyGate.evaluate({
        sessionId: 'sess_risk_1',
        workspaceRoot,
        mode: 'plan',
        toolName: 'limited_read_only',
        riskClass: tools.get('limited_read_only')!.riskClass,
        summary: 'Plugin limited_reader: limited_read_only',
      });
      expect(planReadOnlyDecision.action).toBe('allow');
    } finally {
      host.dispose();
    }
  });
});
