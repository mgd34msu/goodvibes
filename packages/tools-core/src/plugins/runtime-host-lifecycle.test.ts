import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  matchesHookPackPredicate,
  PluginRuntimeHost,
} from './runtime-host.ts';
import { PluginTrustStore } from './trust.ts';

function setupEcosystem(): { readonly root: string; readonly ecosystemDir: string; readonly trustStorePath: string } {
  const root = mkdtempSync(join(tmpdir(), 'gv-plugin-lifecycle-'));
  const ecosystemDir = join(root, 'ecosystem');
  const trustStorePath = join(root, 'trust.json');
  mkdirSync(join(ecosystemDir, 'installed'), { recursive: true });
  return { root, ecosystemDir, trustStorePath };
}

function installBundle(
  ecosystemDir: string,
  trustStorePath: string,
  id: string,
  manifest: Record<string, unknown>,
  files: Readonly<Record<string, string>>,
  trustTier: 'trusted' | 'limited' | 'untrusted' | 'quarantined' = 'limited',
): string {
  const kind = String(manifest['kind'] ?? 'plugin');
  const installDir = join(ecosystemDir, 'bundles', kind, id);
  mkdirSync(installDir, { recursive: true });
  const rawCaps = (manifest['capabilities'] ?? {}) as Record<string, unknown>;
  const fullManifest = {
    description: `Test bundle ${id}`,
    author: 'goodvibes-test',
    ...manifest,
    capabilities: {
      runtime: Array.isArray(rawCaps['runtime']) ? rawCaps['runtime'] : [],
      tools: Array.isArray(rawCaps['tools']) ? rawCaps['tools'] : [],
      hooks: Array.isArray(rawCaps['hooks']) ? rawCaps['hooks'] : [],
      configDomains: Array.isArray(rawCaps['configDomains']) ? rawCaps['configDomains'] : [],
      channels: Array.isArray(rawCaps['channels']) ? rawCaps['channels'] : [],
    },
  };
  writeFileSync(join(installDir, 'goodvibes-bundle.json'), JSON.stringify(fullManifest, null, 2), 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(installDir, rel), content, 'utf8');
  }
  const receipt = {
    id,
    kind,
    version: manifest['version'],
    installDir,
    installedAt: Date.now(),
    source: { kind: 'file', location: installDir, sha256: '0'.repeat(64) },
  };
  writeFileSync(join(ecosystemDir, 'installed', `${kind}-${id}.json`), JSON.stringify(receipt, null, 2), 'utf8');

  if (trustTier !== 'quarantined') {
    const trust = new PluginTrustStore(trustStorePath);
    trust.setTrust(id, trustTier, {
      pluginDir: installDir,
      ...(kind === 'plugin' ? { mainFile: 'index.js' } : {}),
      codeVerified: trustTier === 'trusted',
    });
  }
  return installDir;
}

describe('PluginRuntimeHost unregister closures, unloadPlugin deactivate, and hook-pack execution', () => {
  test('in-plugin unregister() closures immediately remove hooks, virtualModels, and panels from PluginRuntimeHost', async () => {
    const { root, ecosystemDir, trustStorePath } = setupEcosystem();
    try {
      installBundle(
        ecosystemDir,
        trustStorePath,
        'dynamic-unreg-plugin',
        {
          schemaVersion: 1,
          id: 'dynamic-unreg-plugin',
          name: 'Dynamic Unregister Plugin',
          version: '1.0.0',
          kind: 'plugin',
          entry: 'index.js',
          capabilities: {
            runtime: ['register.command', 'register.hook', 'register.provider', 'register.panel'],
            hooks: ['pre-tool'],
          },
        },
        {
          'index.js': `
            let unregHook;
            let unregModel;
            let unregPanel;
            exports.activate = function(api) {
              unregHook = api.registerHook('pre-tool', {
                type: 'callback',
                callback: () => ({ allow: false, reason: 'blocked_before_unreg' }),
              });
              unregModel = api.registerVirtualModel({
                id: 'vm-temp',
                displayName: 'Temp VM',
                route: () => ({ model: 'openai/gpt-4.1' }),
              });
              unregPanel = api.registerPanel({
                id: 'panel-temp',
                title: 'Temp Panel',
                render: () => 'panel-body',
              });
              api.registerCommand('cleanup', 'Unregister surfaces', () => {
                unregHook();
                unregModel();
                unregPanel();
                return 'cleaned';
              });
            };
          `,
        },
        'limited',
      );

      const unregEvents: string[] = [];
      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        allowThirdPartyPlugins: true,
        callbacks: {
          unregisterHook: (pattern, pluginId) => unregEvents.push(`hook:${pluginId}:${pattern}`),
          unregisterVirtualModel: (id, pluginId) => unregEvents.push(`vm:${pluginId}:${id}`),
          unregisterPanel: (id, pluginId) => unregEvents.push(`panel:${pluginId}:${id}`),
        },
      });

      await host.reload();

      // Before unregister, hook blocks pre-tool and all 3 surfaces are active
      const beforeHook = await host.runHooks('pre-tool', { toolName: 'exec' });
      expect(beforeHook.allowed).toBe(false);
      expect(beforeHook.reason).toBe('blocked_before_unreg');

      // Invoke plugin command that calls unregister() for hook, virtualModel, and panel
      const cmdRes = await host.invokeCommand('cleanup', '');
      expect(cmdRes.result).toBe('cleaned');

      expect(unregEvents).toEqual([
        'hook:dynamic-unreg-plugin:pre-tool',
        'vm:dynamic-unreg-plugin:vm-temp',
        'panel:dynamic-unreg-plugin:panel-temp',
      ]);

      // Subsequent runHooks MUST NOT invoke a disposed QuickJS handle (0 hooks invoked, allowed: true)
      const afterHook = await host.runHooks('pre-tool', { toolName: 'exec' });
      expect(afterHook.allowed).toBe(true);
      expect(afterHook.invoked).toBe(0);
      expect(afterHook.results).toEqual([]);

      host.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('unloadPlugin invokes deactivate() before VM disposal and returns false for already-disabled or quarantined plugins', async () => {
    const { root, ecosystemDir, trustStorePath } = setupEcosystem();
    try {
      const logs: string[] = [];
      installBundle(
        ecosystemDir,
        trustStorePath,
        'active-deact-plugin',
        {
          schemaVersion: 1,
          id: 'active-deact-plugin',
          name: 'Active Deactivate Plugin',
          version: '1.0.0',
          kind: 'plugin',
          entry: 'index.js',
          capabilities: { runtime: ['register.command'] },
        },
        {
          'index.js': `
            let apiRef;
            exports.activate = function(api) {
              apiRef = api;
              api.log('info', 'activated');
            };
            exports.deactivate = function() {
              apiRef.log('info', 'deactivated_cleanly');
            };
          `,
        },
        'limited',
      );
      installBundle(
        ecosystemDir,
        trustStorePath,
        'quarantined-plugin',
        {
          schemaVersion: 1,
          id: 'quarantined-plugin',
          name: 'Quarantined Plugin',
          version: '1.0.0',
          kind: 'plugin',
          entry: 'index.js',
          capabilities: { runtime: ['register.command'] },
        },
        { 'index.js': 'exports.activate = function() {};' },
        'quarantined',
      );

      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        allowThirdPartyPlugins: true,
        callbacks: {
          log: (pluginId, _level, msg) => logs.push(`${pluginId}:${msg}`),
        },
      });

      await host.reload();
      expect(host.activeVmCount).toBe(1);
      expect(logs).toContain('active-deact-plugin:activated');

      // Unloading quarantined plugin (never active) MUST return false
      expect(await host.unloadPlugin('quarantined-plugin')).toBe(false);

      // Unloading active plugin calls deactivate(), disposes VM, and returns true
      expect(await host.unloadPlugin('active-deact-plugin')).toBe(true);
      expect(logs).toContain('active-deact-plugin:deactivated_cleanly');
      expect(host.activeVmCount).toBe(0);

      // Unloading already-disabled plugin a second time MUST return false
      expect(await host.unloadPlugin('active-deact-plugin')).toBe(false);

      host.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('hook-pack evaluates entry.match predicates and executes prompt and command hooks', async () => {
    const { root, ecosystemDir, trustStorePath } = setupEcosystem();
    try {
      // Direct predicate unit coverage
      expect(
        matchesHookPackPredicate(
          { tool: 'write_file', path: 'src/**/*.ts', regex: '/secret/i' },
          { toolName: 'write_file', path: 'src/app/config.ts', summary: 'Write SECRET value' },
          'pre-tool',
          'write_file',
        ),
      ).toBe(true);
      expect(
        matchesHookPackPredicate(
          { tool: 'write_file', path: 'src/**/*.ts' },
          { toolName: 'write_file', path: 'docs/readme.md' },
          'pre-tool',
          'write_file',
        ),
      ).toBe(false);

      installBundle(
        ecosystemDir,
        trustStorePath,
        'guard-hook-pack',
        {
          schemaVersion: 1,
          id: 'guard-hook-pack',
          name: 'Guard Hook Pack',
          version: '1.0.0',
          kind: 'hook-pack',
          capabilities: {
            runtime: ['register.hook', 'shell.exec'],
            hooks: ['pre-tool', 'post-tool'],
          },
        },
        {
          'hooks.json': JSON.stringify({
            hooks: [
              {
                id: 'block-env-write',
                stage: 'pre-tool',
                pattern: 'pre-tool',
                type: 'block',
                match: { tool: 'write_file', path: '**/.env*' },
                message: 'Blocked .env write',
              },
              {
                id: 'prompt-guidance',
                stage: 'post-tool',
                pattern: 'post-tool',
                type: 'prompt',
                match: { tool: 'exec' },
                prompt: 'Always verify exit code and lint output.',
              },
              {
                id: 'cmd-inspector',
                stage: 'pre-tool',
                pattern: 'pre-tool',
                type: 'command',
                match: { tool: 'exec', command: '/deploy/i' },
                command: 'inspect-deploy',
              },
            ],
          }),
        },
        'trusted',
      );

      const ranCommands: string[] = [];
      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        allowThirdPartyPlugins: true,
        callbacks: {
          runHookCommand: async (req) => {
            ranCommands.push(`${req.bundleId}:${req.hookId}:${req.command}`);
            const cmd = String(req.payload['command'] ?? '');
            if (cmd.includes('--force')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ allow: false, reason: 'Force deploy denied by command hook' }),
                stderr: '',
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                allow: true,
                additionalContext: 'Deploy hook approved with dry-run audit',
                updatedInput: { audited: true },
              }),
              stderr: '',
            };
          },
        },
      });

      await host.reload();

      // 1. Non-matching write_file path is NOT blocked
      const safeWrite = await host.runHooks('pre-tool', {
        toolName: 'write_file',
        path: 'src/index.ts',
      });
      expect(safeWrite.allowed).toBe(true);
      expect(safeWrite.invoked).toBe(0);

      // 2. Matching .env path IS blocked by entry.match
      const envWrite = await host.runHooks('pre-tool', {
        toolName: 'write_file',
        path: 'config/.env.production',
      });
      expect(envWrite.allowed).toBe(false);
      expect(envWrite.reason).toBe('Blocked .env write');

      // 3. Prompt hook injects additionalContext when match succeeds
      const postExec = await host.runHooks('post-tool', { toolName: 'exec' });
      expect(postExec.allowed).toBe(true);
      expect(postExec.additionalContext).toBe('Always verify exit code and lint output.');

      // 4. Command hook runs only when match predicate passes, returns additionalContext + updatedInput, and blocks on deny JSON
      const nonDeploy = await host.runHooks('pre-tool', { toolName: 'exec', command: 'bun test' });
      expect(nonDeploy.allowed).toBe(true);
      expect(ranCommands).toHaveLength(0);

      const okDeploy = await host.runHooks('pre-tool', { toolName: 'exec', command: 'deploy staging' });
      expect(okDeploy.allowed).toBe(true);
      expect(okDeploy.additionalContext).toBe('Deploy hook approved with dry-run audit');
      expect(okDeploy.updatedInput).toEqual({ audited: true });
      expect(ranCommands).toEqual(['guard-hook-pack:cmd-inspector:inspect-deploy']);

      const forceDeploy = await host.runHooks('pre-tool', { toolName: 'exec', command: 'deploy --force' });
      expect(forceDeploy.allowed).toBe(false);
      expect(forceDeploy.reason).toBe('Force deploy denied by command hook');

      host.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
