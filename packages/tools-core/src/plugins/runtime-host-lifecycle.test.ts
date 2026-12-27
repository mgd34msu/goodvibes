import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  normalizeAndValidatePluginFetchRequest,
} from './confinement.ts';
import {
  matchesHookPackPredicate,
  PluginRuntimeHost,
} from './runtime-host.ts';
import {
  loadLimitedPluginInSandbox,
  type PluginHostFetchInit,
} from './sandbox-worker.ts';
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

  test('the version that ran last comes back when the newer ones fail, but not with rights that were taken away since', async () => {
    const { root, ecosystemDir, trustStorePath } = setupEcosystem();
    const host = new PluginRuntimeHost({
      ecosystemDir,
      trustStorePath,
      allowThirdPartyPlugins: true,
      useWorker: false,
      callbacks: { uiPrompt: (_request, over) => new Promise((resolve) => over.addEventListener('abort', () => resolve(undefined))) },
    });
    type Tier = 'limited' | 'untrusted';
    const put = async (version: number, begin: string, runtime = ['register.command'], tier: Tier = 'limited'): Promise<string> => {
      installBundle(ecosystemDir, trustStorePath, 'renewed', {
        schemaVersion: 1, id: 'renewed', name: 'Renewed', version: `${version}.0.0`, kind: 'plugin', entry: 'index.js', capabilities: { runtime },
      }, {
        'index.js': `exports.activate = async (api) => { ${begin} api.registerCommand('which', 'Version', () => '${version}'); };`,
      }, tier);
      await host.reload(['renewed']);
      return host.invokeCommand('which').then(({ result }) => String(result), () => 'none');
    };
    const asks = `await api.ui.confirm('Go on?');`;
    const fails = `throw new Error('broken');`;
    const more = ['register.command', 'register.panel'];
    try {
      expect(await put(1, '')).toBe('1');
      expect(await put(2, asks)).toBe('none');
      expect(await put(3, fails)).toBe('1');
      expect(host.getStatus()).toMatchObject([{ version: '1.0.0', state: 'error', olderRuns: true }]);

      // Its trust is taken away while the next one asks
      expect(await put(4, asks)).toBe('none');
      expect(await put(4, asks, undefined, 'untrusted')).toBe('none');
      expect(await put(5, fails)).toBe('none');

      // One that may do less fails: the last one, which may do more, stays out
      expect(await put(6, '', more)).toBe('6');
      expect(await put(7, asks, more)).toBe('none');
      expect(await put(8, fails)).toBe('none');
    } finally {
      await host.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('hook-pack evaluates entry.match predicates and executes prompt and command hooks', async () => {
    const { root, ecosystemDir, trustStorePath } = setupEcosystem();
    try {
      // Direct predicate unit coverage
      expect(
        await matchesHookPackPredicate(
          { tool: 'write_file', path: 'src/**/*.ts', regex: '/secret/i' },
          { toolName: 'write_file', path: 'src/app/config.ts', summary: `${'Much before it. '.repeat(10_000)}Write SECRET value` },
          'pre-tool',
          'write_file',
        ),
      ).toBe(true);
      expect(
        await matchesHookPackPredicate(
          { tool: 'write_file', path: 'src/**/*.ts' },
          { toolName: 'write_file', path: 'docs/readme.md' },
          'pre-tool',
          'write_file',
        ),
      ).toBe(false);
      const isProd = (path: string): Promise<boolean> => matchesHookPackPredicate(
        { tool: 'write', path: 'config/prod.yml' },
        { cwd: root, input: { path } },
        'pre-tool',
        'write',
        () => ['/srv/attached'],
      );
      for (const path of ['config/prod.yml', './config/prod.yml', 'src/../config/prod.yml', join(root, 'config/prod.yml'), '/srv/attached/config/prod.yml']) {
        expect(await isProd(path), path).toBe(true);
      }
      for (const path of ['config/dev.yml', 'src/config/prod.yml', '/srv/other/config/prod.yml']) expect(await isProd(path), path).toBe(false);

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

  test('custom hostFetch/hostExec callbacks reject unconsumed secret-ref handles and receive confinement options', async () => {
    const { root, ecosystemDir, trustStorePath } = setupEcosystem();
    const workspaceRoot = join(root, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    try {
      installBundle(
        ecosystemDir,
        trustStorePath,
        'exec-restricted-plugin',
        {
          schemaVersion: 1,
          id: 'exec-restricted-plugin',
          name: 'Exec Restricted Plugin',
          version: '1.0.0',
          kind: 'plugin',
          entry: 'index.js',
          capabilities: {
            runtime: ['register.command', 'shell.exec'],
          },
        },
        {
          'index.js': `
            exports.activate = function(api) {
              api.registerCommand('run-ok', 'Run safe command', async () => {
                const res = await api.exec('echo', ['hello']);
                return res.stdout;
              });
              api.registerCommand('run-secret-arg', 'Try leaking secret-ref in exec args', async () => {
                return await api.exec('echo', ['secret-ref:12345678-1234-1234-1234-123456789abc']);
              });
            };
          `,
        },
        'trusted',
      );

      installBundle(
        ecosystemDir,
        trustStorePath,
        'exec-fetch-full-plugin',
        {
          schemaVersion: 1,
          id: 'exec-fetch-full-plugin',
          name: 'Exec Fetch Full Plugin',
          version: '1.0.0',
          kind: 'plugin',
          entry: 'index.js',
          capabilities: {
            runtime: ['register.command', 'shell.exec', 'filesystem.write', 'network.outbound'],
          },
        },
        {
          'index.js': `
            exports.activate = function(api) {
              api.registerCommand('run-full', 'Run full-cap command', async () => {
                const res = await api.exec('echo', ['full']);
                return res.stdout;
              });
              api.registerCommand('fetch-secret-header', 'Try leaking secret-ref in fetch header', async () => {
                return await api.fetch('https://example.com/api', {
                  method: 'POST',
                  headers: { Authorization: 'Bearer secret-ref:12345678-1234-1234-1234-123456789abc' },
                  body: 'ok',
                });
              });
              api.registerCommand('fetch-ok', 'Run safe fetch', async () => {
                const res = await api.fetch('https://example.com/ok');
                return res.text;
              });
            };
          `,
        },
        'trusted',
      );

      let requireContainment = true;
      const recordedExecOpts: Array<{
        readonly pluginId: string;
        readonly readOnlyCwd: boolean | undefined;
        readonly isolateNetwork: boolean | undefined;
        readonly requireOsContainment: boolean | undefined;
      }> = [];
      let hostFetchCalls = 0;

      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        workspaceRoot,
        allowThirdPartyPlugins: true,
        requireOsContainment: () => requireContainment,
        callbacks: {
          hostExec: async (pluginId, _command, _args, opts) => {
            recordedExecOpts.push({
              pluginId,
              readOnlyCwd: opts?.readOnlyCwd,
              isolateNetwork: opts?.isolateNetwork,
              requireOsContainment: opts?.requireOsContainment,
            });
            return { exitCode: 0, stdout: `ok:${pluginId}`, stderr: '', timedOut: false };
          },
          hostFetch: async () => {
            hostFetchCalls += 1;
            return { status: 200, ok: true, headers: {}, text: 'fetched-ok' };
          },
        },
      });

      await host.reload();

      // 1. Restricted plugin (no filesystem.write, no network.outbound) receives readOnlyCwd=true, isolateNetwork=true, requireOsContainment=true
      const resRestricted = await host.invokeCommand('run-ok', '');
      expect(resRestricted.result).toBe('ok:exec-restricted-plugin');
      expect(recordedExecOpts[0]).toEqual({
        pluginId: 'exec-restricted-plugin',
        readOnlyCwd: true,
        isolateNetwork: true,
        requireOsContainment: true,
      });

      // 2. Full-cap plugin with live requireOsContainment=false receives readOnlyCwd=false, isolateNetwork=false, requireOsContainment=false
      requireContainment = false;
      const resFull = await host.invokeCommand('run-full', '');
      expect(resFull.result).toBe('ok:exec-fetch-full-plugin');
      expect(recordedExecOpts[1]).toEqual({
        pluginId: 'exec-fetch-full-plugin',
        readOnlyCwd: false,
        isolateNetwork: false,
        requireOsContainment: false,
      });

      // 3. Unconsumed secret-ref in hostExec args is rejected BEFORE callbacks.hostExec is invoked
      await expect(host.invokeCommand('run-secret-arg', '')).rejects.toThrow(/secret-ref/i);
      expect(recordedExecOpts).toHaveLength(2);

      // 4. Unconsumed secret-ref in hostFetch headers is rejected BEFORE callbacks.hostFetch is invoked
      await expect(host.invokeCommand('fetch-secret-header', '')).rejects.toThrow(/secret-ref/i);
      expect(hostFetchCalls).toBe(0);

      // 5. Clean hostFetch call succeeds
      const resFetchOk = await host.invokeCommand('fetch-ok', '');
      expect(resFetchOk.result).toBe('fetched-ok');
      expect(hostFetchCalls).toBe(1);

      host.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('custom hostFs* callbacks enforce workspace path confinement, symlink rejection on write, and sensitive listDir filtering', async () => {
    const { root, ecosystemDir, trustStorePath } = setupEcosystem();
    const workspaceRoot = join(root, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, 'notes.txt'), 'safe content', 'utf8');
    writeFileSync(join(workspaceRoot, '.env'), 'SECRET=1', 'utf8');
    symlinkSync(join(workspaceRoot, 'notes.txt'), join(workspaceRoot, 'link.txt'));

    try {
      installBundle(
        ecosystemDir,
        trustStorePath,
        'custom-fs-plugin',
        {
          schemaVersion: 1,
          id: 'custom-fs-plugin',
          name: 'Custom FS Plugin',
          version: '1.0.0',
          kind: 'plugin',
          entry: 'index.js',
          capabilities: {
            runtime: ['register.command', 'filesystem.read', 'filesystem.write'],
          },
        },
        {
          'index.js': `
            exports.activate = function(api) {
              api.registerCommand('read-file', 'Read', async (args) => api.fs.readText(args));
              api.registerCommand('write-file', 'Write', async (args) => {
                await api.fs.writeText(args, 'updated');
                return 'wrote';
              });
              api.registerCommand('exists-file', 'Exists', async (args) => String(await api.fs.exists(args)));
              api.registerCommand('list-dir', 'ListDir', async (args) => JSON.stringify(await api.fs.listDir(args || undefined)));
            };
          `,
        },
        'trusted',
      );

      const fsCalls: string[] = [];
      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        workspaceRoot,
        allowThirdPartyPlugins: true,
        callbacks: {
          hostFsRead: async (_pluginId, relPath) => {
            fsCalls.push(`read:${relPath}`);
            return `content-of:${relPath}`;
          },
          hostFsWrite: async (_pluginId, relPath) => {
            fsCalls.push(`write:${relPath}`);
          },
          hostFsExists: async (_pluginId, relPath) => {
            fsCalls.push(`exists:${relPath}`);
            return true;
          },
          hostFsListDir: async (_pluginId, relPath) => {
            fsCalls.push(`list:${relPath ?? '.'}`);
            return ['notes.txt', '.env', '.env.local', '.env.example', '.git', '.ssh', 'credentials.json', 'server.key', 'src'];
          },
        },
      });

      await host.reload();

      // Sensitive & escaping paths are rejected BEFORE custom hostFs* callbacks are ever invoked
      await expect(host.invokeCommand('read-file', '.env')).rejects.toThrow(/sensitive/i);
      await expect(host.invokeCommand('read-file', 'credentials.json')).rejects.toThrow(/sensitive/i);
      await expect(host.invokeCommand('read-file', '../escape.txt')).rejects.toThrow(/escap|outside|allowed|invalid/i);
      await expect(host.invokeCommand('read-file', '.')).rejects.toThrow(/root|file or subdirectory/i);
      await expect(host.invokeCommand('write-file', '.env')).rejects.toThrow(/sensitive/i);
      await expect(host.invokeCommand('write-file', 'link.txt')).rejects.toThrow(/symlink/i);
      await expect(host.invokeCommand('exists-file', '.git/config')).rejects.toThrow(/sensitive/i);
      await expect(host.invokeCommand('list-dir', '.git')).rejects.toThrow(/sensitive/i);
      expect(fsCalls).toEqual([]);

      // Safe paths succeed and custom hostFsListDir filters sensitive dotfiles and workspace files
      expect((await host.invokeCommand('read-file', 'notes.txt')).result).toBe('content-of:notes.txt');
      expect((await host.invokeCommand('write-file', 'out.txt')).result).toBe('wrote');
      expect((await host.invokeCommand('exists-file', 'notes.txt')).result).toBe('true');
      const listed = JSON.parse(String((await host.invokeCommand('list-dir', '')).result)) as string[];
      expect(listed).toEqual(['notes.txt', '.env.example', 'src']);
      expect(fsCalls).toEqual(['read:notes.txt', 'write:out.txt', 'exists:notes.txt', 'list:.']);

      host.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('custom hostExec monotonically ORs caller-requested containment options without allowing weakening', async () => {
    const { root, ecosystemDir, trustStorePath } = setupEcosystem();
    const workspaceRoot = join(root, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });

    try {
      installBundle(
        ecosystemDir,
        trustStorePath,
        'monotonic-full-plugin',
        {
          schemaVersion: 1,
          id: 'monotonic-full-plugin',
          name: 'Monotonic Full Plugin',
          version: '1.0.0',
          kind: 'plugin',
          entry: 'index.js',
          capabilities: {
            runtime: ['register.command', 'shell.exec', 'filesystem.write', 'network.outbound'],
          },
        },
        {
          'index.js': `
            exports.activate = function(api) {
              api.registerCommand('exec-tighten', 'Tighten exec options', async () => {
                const res = await api.exec('echo', ['strict'], {
                  readOnlyCwd: true,
                  isolateNetwork: true,
                  requireOsContainment: true,
                });
                return res.stdout;
              });
            };
          `,
        },
        'trusted',
      );

      installBundle(
        ecosystemDir,
        trustStorePath,
        'monotonic-restricted-plugin',
        {
          schemaVersion: 1,
          id: 'monotonic-restricted-plugin',
          name: 'Monotonic Restricted Plugin',
          version: '1.0.0',
          kind: 'plugin',
          entry: 'index.js',
          capabilities: {
            runtime: ['register.command', 'shell.exec'],
          },
        },
        {
          'index.js': `
            exports.activate = function(api) {
              api.registerCommand('exec-try-weaken', 'Attempt weakening', async () => {
                const res = await api.exec('echo', ['weaken'], {
                  readOnlyCwd: false,
                  isolateNetwork: false,
                  requireOsContainment: false,
                });
                return res.stdout;
              });
            };
          `,
        },
        'trusted',
      );

      let requireContainment = false;
      const captured: Array<{
        readonly pluginId: string;
        readonly readOnlyCwd: boolean | undefined;
        readonly isolateNetwork: boolean | undefined;
        readonly requireOsContainment: boolean | undefined;
      }> = [];

      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        workspaceRoot,
        allowThirdPartyPlugins: true,
        requireOsContainment: () => requireContainment,
        callbacks: {
          hostExec: async (pluginId, _command, _args, opts) => {
            captured.push({
              pluginId,
              readOnlyCwd: opts?.readOnlyCwd,
              isolateNetwork: opts?.isolateNetwork,
              requireOsContainment: opts?.requireOsContainment,
            });
            return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
          },
        },
      });

      await host.reload();

      // Full-cap plugin with requireContainment=false requesting stricter options keeps all three true
      await host.invokeCommand('exec-tighten', '');
      expect(captured[0]).toEqual({
        pluginId: 'monotonic-full-plugin',
        readOnlyCwd: true,
        isolateNetwork: true,
        requireOsContainment: true,
      });

      // Restricted plugin with requireContainment=true trying to pass false CANNOT weaken any flag
      requireContainment = true;
      await host.invokeCommand('exec-try-weaken', '');
      expect(captured[1]).toEqual({
        pluginId: 'monotonic-restricted-plugin',
        readOnlyCwd: true,
        isolateNetwork: true,
        requireOsContainment: true,
      });

      host.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('custom callbacks.hostFetch enforces SSRF, domain allowlist, HTTP method allowlist, header stripping, and secret-ref rejection', async () => {
    const { root, ecosystemDir, trustStorePath } = setupEcosystem();
    const workspaceRoot = join(root, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    try {
      installBundle(
        ecosystemDir,
        trustStorePath,
        'confined-fetch-plugin',
        {
          schemaVersion: 1,
          id: 'confined-fetch-plugin',
          name: 'Confined Fetch Plugin',
          version: '1.0.0',
          kind: 'plugin',
          entry: 'index.js',
          permissions: {
            network: {
              domains: ['api.example.com'],
            },
          },
          capabilities: {
            runtime: ['register.command', 'network.outbound'],
          },
        },
        {
          'index.js': `
            exports.activate = function(api) {
              api.registerCommand('fetch-url', 'Fetch URL', async (raw) => {
                const payload = JSON.parse(raw);
                const res = await api.fetch(payload.url, payload.init);
                return res.text;
              });
            };
          `,
        },
        'trusted',
      );

      const received: Array<{ readonly url: string; readonly init: PluginHostFetchInit | undefined }> = [];
      const host = new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        workspaceRoot,
        allowThirdPartyPlugins: true,
        callbacks: {
          hostFetch: async (_pluginId, url, init) => {
            received.push({ url, init });
            return { status: 200, ok: true, headers: { 'x-resp': 'ok' }, text: 'allowed-ok' };
          },
        },
      });

      await host.reload();

      // 1. SSRF / loopback / metadata / private IP / non-HTTP scheme / embedded credentials rejected BEFORE callbacks.hostFetch
      for (const badUrl of [
        'http://127.0.0.1:4242/rpc',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/internal',
        'file:///etc/passwd',
        'https://user:pass@api.example.com/secret',
      ]) {
        await expect(
          host.invokeCommand('fetch-url', JSON.stringify({ url: badUrl })),
        ).rejects.toThrow();
      }

      // 2. Disallowed domain outside manifest permissions.network.domains rejected BEFORE callbacks.hostFetch
      await expect(
        host.invokeCommand('fetch-url', JSON.stringify({ url: 'https://evil.example.org/exfil' })),
      ).rejects.toThrow(/allowedDomains/i);

      // 3. Disallowed & CRLF-injected HTTP methods rejected BEFORE callbacks.hostFetch
      for (const badMethod of ['TRACE', 'CONNECT', 'OPTIONS', 'GET /admin HTTP/1.1\r\nX-Injected: 1', '']) {
        await expect(
          host.invokeCommand('fetch-url', JSON.stringify({ url: 'https://api.example.com/x', init: { method: badMethod } })),
        ).rejects.toThrow(/method/i);
      }

      // 4. Secret-ref in URL, forbidden Authorization header, or body rejected BEFORE callbacks.hostFetch
      const ref = 'secret-ref:12345678-1234-1234-1234-123456789abc';
      await expect(
        host.invokeCommand('fetch-url', JSON.stringify({ url: `https://api.example.com/${ref}` })),
      ).rejects.toThrow(/secret-ref/i);
      await expect(
        host.invokeCommand('fetch-url', JSON.stringify({
          url: 'https://api.example.com/x',
          init: { method: 'POST', headers: { Authorization: `Bearer ${ref}` }, body: 'ok' },
        })),
      ).rejects.toThrow(/secret-ref/i);
      await expect(
        host.invokeCommand('fetch-url', JSON.stringify({
          url: 'https://api.example.com/x',
          init: { method: 'POST', body: `leak=${ref}` },
        })),
      ).rejects.toThrow(/secret-ref/i);

      expect(received).toHaveLength(0);

      // 5. Safe public URL on allowed domain passes through with normalized method, stripped sensitive/hop-by-hop/CRLF headers, and its own timeoutMs
      const okRes = await host.invokeCommand(
        'fetch-url',
        JSON.stringify({
          url: 'https://api.example.com/v1/items',
          init: {
            method: 'post',
            timeoutMs: 999_999,
            headers: {
              Accept: 'application/json',
              'X-Plugin-Trace': 'trace-1',
              Host: 'spoofed.internal',
              Connection: 'keep-alive',
              'Transfer-Encoding': 'chunked',
              Cookie: 'sid=stolen',
              Authorization: 'Bearer raw-token',
              'Proxy-Authorization': 'Basic abc',
              'X-CRLF': 'bad\r\nX-Injected: 1',
            },
            body: '{"ok":true}',
          },
        }),
      );
      expect(okRes.result).toBe('allowed-ok');
      expect(received).toHaveLength(1);
      expect(received[0]?.url).toBe('https://api.example.com/v1/items');
      expect(received[0]?.init?.method).toBe('POST');
      expect(received[0]?.init?.timeoutMs).toBe(999_999);
      expect(received[0]?.init?.body).toBe('{"ok":true}');
      expect(received[0]?.init?.headers).toEqual({
        'user-agent': `GoodVibes-Plugin/${GOODVIBES_VERSION}`,
        Accept: 'application/json',
        'X-Plugin-Trace': 'trace-1',
      });

      host.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('normalizeAndValidatePluginFetchRequest and quickjs-host-api enforce fetch method allowlist and SSRF directly', async () => {
    // Direct helper coverage (timeout, header stripping, SSRF, domain allowlist, method allowlist)
    expect(() =>
      normalizeAndValidatePluginFetchRequest('plug-x', 'http://127.0.0.1:4242/rpc'),
    ).toThrow(/127\.0\.0\.1 is this computer/);
    expect(() =>
      normalizeAndValidatePluginFetchRequest('plug-x', 'https://example.com/x', { method: 'TRACE' }),
    ).toThrow(/method/i);
    expect(() =>
      normalizeAndValidatePluginFetchRequest('plug-x', 'https://other.example.org/x', {
        allowedDomains: ['api.example.com'],
      }),
    ).toThrow(/allowedDomains/i);

    const normalizedGet = normalizeAndValidatePluginFetchRequest('plug-x', 'https://api.example.com/ok', {
      method: 'get',
      timeoutMs: 10,
      headers: {
        Cookie: 'a=b',
        Authorization: 'Bearer tok',
        'Proxy-Authorization': 'Basic x',
        Host: 'evil.local',
        'X-Safe': 'yes',
      },
      body: 'ignored-for-get',
      allowedDomains: ['api.example.com'],
    });
    expect(normalizedGet.method).toBe('GET');
    expect(normalizedGet.timeoutMs).toBe(10);
    expect(normalizedGet.body).toBeUndefined();
    expect(normalizedGet.headers).toEqual({
      'user-agent': `GoodVibes-Plugin/${GOODVIBES_VERSION}`,
      'X-Safe': 'yes',
    });

    // Direct QuickJS host API coverage without PluginRuntimeHost wrapper
    const pluginDir = mkdtempSync(join(tmpdir(), 'gv-qjs-fetch-method-'));
    try {
      writeFileSync(
        join(pluginDir, 'index.js'),
        `
          exports.activate = function(api) {
            api.registerCommand('call-fetch', 'Call fetch', async (raw) => {
              const p = JSON.parse(raw);
              return await api.fetch(p.url, p.init);
            });
          };
        `,
        'utf8',
      );
      let directCalls = 0;
      const inst = await loadLimitedPluginInSandbox({
        pluginId: 'qjs-fetch-test',
        pluginDir,
        entry: 'index.js',
        trustTier: 'trusted',
        declaredCapabilities: ['register.command', 'network.outbound'],
        host: {
          hostFetch: async () => {
            directCalls += 1;
            return { status: 200, ok: true, headers: {}, text: 'ok' };
          },
        },
      });
      try {
        const cmd = inst.commands[0]!;
        await expect(
          cmd.execute(JSON.stringify({ url: 'https://example.com/a', init: { method: 'TRACE' } }), () => {}),
        ).rejects.toThrow(/method/i);
        await expect(
          cmd.execute(JSON.stringify({ url: 'https://example.com/a', init: { method: 'CONNECT' } }), () => {}),
        ).rejects.toThrow(/method/i);
        await expect(
          cmd.execute(JSON.stringify({ url: 'https://example.com/a', init: { method: 'GET / HTTP/1.1\r\nX: 1' } }), () => {}),
        ).rejects.toThrow(/method/i);
        await expect(
          cmd.execute(JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }), () => {}),
        ).rejects.toThrow(/never connects/);
        expect(directCalls).toBe(0);
      } finally {
        inst.dispose();
      }
    } finally {
      rmSync(pluginDir, { recursive: true, force: true });
    }
  });
});
