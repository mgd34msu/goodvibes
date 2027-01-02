import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isIgnoredDevWatchPath } from './dev-hot-reload.ts';
import { PluginRuntimeHost } from './host.ts';
import { PluginTrustStore } from './trust.ts';
import type { StoredPluginValue } from './validators.ts';
import { loadLimitedPluginInWorker } from './worker-proxy.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function installTestPlugin(
  ecosystemDir: string,
  trustStorePath: string,
  opts: {
    readonly id: string;
    readonly code: string;
    readonly capabilities?: readonly string[] | undefined;
    readonly tier?: 'untrusted' | 'limited' | 'trusted' | undefined;
    readonly tools?: readonly string[] | undefined;
  },
): string {
  const manifest = {
    schemaVersion: 1,
    id: opts.id,
    name: `Plugin ${opts.id}`,
    version: '1.0.0',
    description: `Test plugin ${opts.id}`,
    kind: 'plugin',
    author: 'test',
    entry: 'index.js',
    capabilities: {
      runtime: opts.capabilities ?? ['register.tool', 'register.command', 'register.panel'],
      tools: opts.tools ?? ['*'],
      hooks: [],
      configDomains: ['*'],
      channels: [],
    },
  };
  const installDir = join(ecosystemDir, 'bundles', 'plugin', opts.id);
  mkdirSync(installDir, { recursive: true });
  mkdirSync(join(ecosystemDir, 'installed'), { recursive: true });
  writeFileSync(join(installDir, 'goodvibes-bundle.json'), JSON.stringify(manifest, null, 2), 'utf8');
  writeFileSync(join(installDir, 'index.js'), opts.code, 'utf8');
  const receipt = {
    id: opts.id,
    kind: 'plugin',
    version: '1.0.0',
    installDir,
    installedAt: Date.now(),
    source: { kind: 'file', location: installDir, sha256: '0'.repeat(64) },
  };
  writeFileSync(join(ecosystemDir, 'installed', `plugin-${opts.id}.json`), JSON.stringify(receipt, null, 2), 'utf8');

  if (opts.tier && opts.tier !== 'untrusted') {
    const trustStore = new PluginTrustStore(trustStorePath);
    trustStore.setTrust(opts.id, opts.tier, {
      kind: 'plugin',
      pluginDir: installDir,
      mainFile: 'index.js',
      ...(opts.tier === 'trusted' ? { codeVerified: true } : {}),
    });
  }
  return installDir;
}

/** Simple disk-backed KV store for PluginRuntimeHost persistence tests. */
function createFileBackedKv(filePath: string) {
  const readAll = (): Record<string, Record<string, string>> => {
    if (!existsSync(filePath)) return {};
    return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, Record<string, string>>;
  };
  const writeAll = (data: Record<string, Record<string, string>>): void => {
    writeFileSync(filePath, JSON.stringify(data, null, 2));
  };
  return {
    get: (pluginId: string, key: string): string | undefined => readAll()[pluginId]?.[key],
    set: (pluginId: string, key: string, value: StoredPluginValue): void => {
      const data = readAll();
      data[pluginId] = data[pluginId] ?? {};
      data[pluginId]![key] = typeof value === 'string' ? value : new TextDecoder().decode(value);
      writeAll(data);
    },
    delete: (pluginId: string, key: string): boolean => {
      const data = readAll();
      const bucket = data[pluginId];
      if (!bucket || !Object.hasOwn(bucket, key)) return false;
      delete bucket[key];
      writeAll(data);
      return true;
    },
    list: (pluginId: string, prefix?: string): string[] => {
      const keys = Object.keys(readAll()[pluginId] ?? {}).sort();
      return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
    },
  };
}

describe('Worker-isolated QuickJS-WASM plugin runtime (#1)', () => {
  test('infinite synchronous while(true) loop in Worker never blocks the main event loop and quarantines on timeout', async () => {
    const pluginDir = makeTempDir('gv-worker-spin-');
    writeFileSync(
      join(pluginDir, 'index.js'),
      `
      module.exports = {
        activate(api) {
          api.registerTool('spin_forever', { type: 'object', properties: {} }, () => {
            while (true) {}
          });
          api.registerTool('echo_cfg', { type: 'object', properties: {} }, () => {
            return { cfg: api.getConfig('greeting') };
          });
        }
      };
      `,
    );

    const quarantinedReasons: string[] = [];
    const instance = await loadLimitedPluginInWorker({
      pluginId: 'spinner',
      pluginDir,
      trustTier: 'limited',
      declaredCapabilities: ['register.tool'],
      timeoutMs: 1_000,
      host: {
        getConfig: (key) => (key === 'greeting' ? 'hello-from-main' : undefined),
        onQuarantined: (reason) => {
          quarantinedReasons.push(reason);
        },
      },
    });

    try {
      const echoTool = instance.tools.find((t) => t.name === 'echo_cfg');
      expect(echoTool).toBeDefined();
      expect(await echoTool!.execute({})).toEqual({ cfg: 'hello-from-main' });

      // Start a real loopback HTTP server on the main thread to prove zero event-loop blocking
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response('pong'),
      });

      try {
        const spinTool = instance.tools.find((t) => t.name === 'spin_forever');
        expect(spinTool).toBeDefined();

        const spinPromise = spinTool!.execute({}).then(
          () => ({ ok: true as const }),
          (err: unknown) => ({ ok: false as const, message: err instanceof Error ? err.message : String(err) }),
        );

        // Fire a main-thread loopback HTTP request while the Worker is actively spinning in while(true)
        const probeResp = await fetch(`http://127.0.0.1:${server.port}/ping`);
        expect(await probeResp.text()).toBe('pong');

        const spinRes = await spinPromise;
        expect(spinRes.ok).toBe(false);
        if (!spinRes.ok) {
          expect(spinRes.message).toMatch(/timed out|disposed/i);
        }

        // Exhausting the 2x cumulative CPU budget quarantines and disposes the Worker
        await expect(spinTool!.execute({})).rejects.toThrow(/timed out|disposed|budget/i);
        expect(quarantinedReasons.length).toBeGreaterThanOrEqual(1);
        expect(instance.disposed).toBe(true);
      } finally {
        server.stop(true);
      }
    } finally {
      instance.dispose();
    }
  });
});

describe('Plugin-scoped persistent KV storage (#5.1)', () => {
  test('persists across host restarts, isolates namespaces across plugins, and takes large values', async () => {
    const rootDir = makeTempDir('gv-kv-persist-');
    const kvPath = join(rootDir, 'kv.json');
    const ecosystemDir = join(rootDir, 'ecosystem');
    const trustStorePath = join(rootDir, 'plugin-trust.json');
    mkdirSync(ecosystemDir, { recursive: true });

    const kvPluginCode = `
      module.exports = {
        activate(api) {
          api.registerTool('kv_op', {
            type: 'object',
            properties: {
              op: { type: 'string' },
              key: { type: 'string' },
              value: {},
              prefix: { type: 'string' },
            },
            required: ['op'],
          }, async (args) => {
            if (args.op === 'get') return await api.storage.get(args.key);
            if (args.op === 'set') { await api.storage.set(args.key, args.value); return { ok: true }; }
            if (args.op === 'delete') return await api.storage.delete(args.key);
            if (args.op === 'list') return await api.storage.list(args.prefix);
            throw new Error('unknown op');
          });
        }
      };
    `;

    installTestPlugin(ecosystemDir, trustStorePath, {
      id: 'plug-alpha',
      code: kvPluginCode.replace("'kv_op'", "'alpha_kv'"),
      tools: ['alpha_kv'],
      tier: 'limited',
    });
    installTestPlugin(ecosystemDir, trustStorePath, {
      id: 'plug-beta',
      code: kvPluginCode.replace("'kv_op'", "'beta_kv'"),
      tools: ['beta_kv'],
      tier: 'limited',
    });

    const kv = createFileBackedKv(kvPath);
    const makeHost = (): PluginRuntimeHost =>
      new PluginRuntimeHost({
        ecosystemDir,
        trustStorePath,
        workspaceRoot: rootDir,
        callbacks: {
          hostStorageGet: (pid, key) => kv.get(pid, key),
          hostStorageSet: (pid, key, value) => kv.set(pid, key, value),
          hostStorageDelete: (pid, key) => kv.delete(pid, key),
          hostStorageList: (pid, prefix) => kv.list(pid, prefix),
        },
      });

    // Boot 1: write from alpha, verify beta isolation, verify what is refused
    const host1 = makeHost();
    try {
      await host1.loadAll();
      const alphaTool = host1.listTools().find((t) => t.name === 'alpha_kv');
      const betaTool = host1.listTools().find((t) => t.name === 'beta_kv');
      expect(alphaTool).toBeDefined();
      expect(betaTool).toBeDefined();

      expect(await alphaTool!.execute({ op: 'set', key: 'state:count', value: { n: 42, tags: ['a', 'b'] } })).toEqual({ ok: true });
      expect(await alphaTool!.execute({ op: 'set', key: 'pref:theme', value: 'dark' })).toEqual({ ok: true });
      expect(await alphaTool!.execute({ op: 'list', prefix: 'pref:' })).toEqual(['pref:theme']);
      expect(await alphaTool!.execute({ op: 'get', key: 'state:count' })).toEqual({ n: 42, tags: ['a', 'b'] });

      // Cross-plugin isolation: beta cannot read, list, or delete alpha's keys
      expect(await betaTool!.execute({ op: 'get', key: 'state:count' })).toBeUndefined();
      expect(await betaTool!.execute({ op: 'list' })).toEqual([]);
      expect(await betaTool!.execute({ op: 'delete', key: 'state:count' })).toBe(false);

      // A large value stays whole. An empty key and one of more than 256 characters are refused.
      const large = 'ä"\n'.repeat(1_000_000);
      expect(await alphaTool!.execute({ op: 'set', key: 'large', value: large })).toEqual({ ok: true });
      expect(await alphaTool!.execute({ op: 'get', key: 'large' }) === large).toBe(true);
      expect(await alphaTool!.execute({ op: 'delete', key: 'large' })).toBe(true);
      await expect(alphaTool!.execute({ op: 'set', key: '', value: 1 })).rejects.toThrow(/key/i);
      await expect(alphaTool!.execute({ op: 'set', key: 'k'.repeat(300), value: 1 })).rejects.toThrow(/key/i);
    } finally {
      host1.dispose();
    }

    // Boot 2: fresh PluginRuntimeHost proves persistence across restart
    const host2 = makeHost();
    try {
      await host2.loadAll();
      const alphaTool = host2.listTools().find((t) => t.name === 'alpha_kv');
      expect(alphaTool).toBeDefined();
      expect(await alphaTool!.execute({ op: 'get', key: 'state:count' })).toEqual({ n: 42, tags: ['a', 'b'] });
      expect(await alphaTool!.execute({ op: 'list' })).toEqual(['pref:theme', 'state:count']);
      expect(await alphaTool!.execute({ op: 'delete', key: 'pref:theme' })).toBe(true);
      expect(await alphaTool!.execute({ op: 'list' })).toEqual(['state:count']);
    } finally {
      host2.dispose();
    }
  });
});

describe('Opt-in live dev plugin hot reload (#5.3)', () => {
  test('ignores .git, node_modules, and editor temp files', () => {
    expect(isIgnoredDevWatchPath('.git/HEAD')).toBe(true);
    expect(isIgnoredDevWatchPath('node_modules/pkg/index.js')).toBe(true);
    expect(isIgnoredDevWatchPath('.index.js.swp')).toBe(true);
    expect(isIgnoredDevWatchPath('index.js~')).toBe(true);
    expect(isIgnoredDevWatchPath('src/index.js')).toBe(false);
  });

  test('reloads a limited local dev plugin on file edit into a fresh Worker, preserves KV, and never escalates untrusted/trusted', async () => {
    const rootDir = makeTempDir('gv-hot-reload-');
    const kvPath = join(rootDir, 'kv.json');
    const ecosystemDir = join(rootDir, 'ecosystem');
    const trustStorePath = join(rootDir, 'plugin-trust.json');
    mkdirSync(ecosystemDir, { recursive: true });

    const devDir = installTestPlugin(ecosystemDir, trustStorePath, {
      id: 'dev-live',
      tier: 'limited',
      tools: ['dev_ver', 'dev_save'],
      code: `
        module.exports = {
          activate(api) {
            api.registerTool('dev_ver', { type: 'object', properties: {} }, async () => {
              const saved = await api.storage.get('note');
              return { version: 'v1', saved };
            });
            api.registerTool('dev_save', { type: 'object', properties: { note: { type: 'string' } } }, async (args) => {
              await api.storage.set('note', args.note);
              return { ok: true };
            });
            module.exports.api = api;
          },
          async deactivate() {
            await module.exports.api.storage.set('at-end', 'saved by v1');
          }
        };
      `,
    });

    // Also install an untrusted plugin to prove hot reload NEVER elevates it
    const untrustedDir = installTestPlugin(ecosystemDir, trustStorePath, {
      id: 'untrusted-dev',
      tier: 'untrusted',
      tools: ['nope', 'still_nope'],
      code: `module.exports = { activate(api) { api.registerTool('nope', { type: 'object', properties: {} }, () => 'nope'); } };`,
    });

    const kv = createFileBackedKv(kvPath);
    let resolveReload!: (ids: readonly string[]) => void;
    let reloadSettled = false;
    let editedDevLive = false;
    const reloadPromise = new Promise<readonly string[]>((resolve) => {
      resolveReload = resolve;
    });

    const host = new PluginRuntimeHost({
      ecosystemDir,
      trustStorePath,
      workspaceRoot: rootDir,
      watchDevPlugins: true,
      devHotReloadDebounceMs: 40,
      callbacks: {
        hostStorageGet: (pid, key) => kv.get(pid, key),
        hostStorageSet: (pid, key, value) => kv.set(pid, key, value),
        hostStorageDelete: (pid, key) => kv.delete(pid, key),
        hostStorageList: (pid, prefix) => kv.list(pid, prefix),
        onHotReloaded: (changedIds, statuses) => {
          if (!editedDevLive || reloadSettled || !changedIds.includes('dev-live')) return;
          const devStatus = statuses.find((s) => s.id === 'dev-live');
          if (devStatus?.state === 'active' && devStatus.tools.includes('dev_ver') && !devStatus.tools.includes('dev_save')) {
            reloadSettled = true;
            resolveReload(changedIds);
          }
        },
      },
    });

    try {
      expect(host.devHotReloadEnabled).toBe(true);
      await host.loadAll();

      const saveTool = host.listTools().find((t) => t.name === 'dev_save');
      const verToolV1 = host.listTools().find((t) => t.name === 'dev_ver');
      expect(saveTool).toBeDefined();
      expect(verToolV1).toBeDefined();
      await saveTool!.execute({ note: 'persists-across-hot-reload' });
      expect(await verToolV1!.execute({})).toEqual({
        version: 'v1',
        saved: 'persists-across-hot-reload',
      });

      // Edit untrusted plugin first and then edit dev-live to v2
      writeFileSync(
        join(untrustedDir, 'index.js'),
        `module.exports = { activate(api) { api.registerTool('still_nope', { type: 'object', properties: {} }, () => 'nope'); } };`,
      );
      editedDevLive = true;
      writeFileSync(
        join(devDir, 'index.js'),
        `
        module.exports = {
          async activate(api) {
            const atEnd = await api.storage.get('at-end');
            api.registerTool('dev_ver', { type: 'object', properties: {} }, async () => {
              const saved = await api.storage.get('note');
              return { version: 'v2', saved, atEnd };
            });
          }
        };
        `,
      );

      const changedIds = await reloadPromise;
      expect(changedIds).toContain('dev-live');

      const verToolV2 = host.listTools().find((t) => t.name === 'dev_ver');
      expect(verToolV2).toBeDefined();
      expect(await verToolV2!.execute({})).toEqual({
        version: 'v2',
        saved: 'persists-across-hot-reload',
        // The version before it had saved this before the new one began.
        atEnd: 'saved by v1',
      });

      // Untrusted plugin MUST remain quarantined
      const untrustedStatus = host.getStatus().find((s) => s.id === 'untrusted-dev');
      expect(untrustedStatus?.state).toBe('quarantined');
      expect(host.listTools().some((t) => t.name === 'still_nope')).toBe(false);

      // Disabling devHotReload tears down watchers cleanly
      host.setDevHotReload(false);
      expect(host.devHotReloadEnabled).toBe(false);
    } finally {
      host.dispose();
    }
  });
});
