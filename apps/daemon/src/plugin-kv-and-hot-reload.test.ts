import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink } from '@goodvibes/kernel';
import { PluginTrustStore } from '@goodvibes/tools-core';
import { startDaemon } from './server.ts';

const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    try {
      rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly ok: boolean; readonly result?: T | undefined; readonly message?: string | undefined }> {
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
    readonly result?: T | undefined;
    readonly message?: string | undefined;
  };
  return { status: resp.status, ...body };
}

function installLocalLimitedPlugin(
  dataDir: string,
  id: string,
  code: string,
): string {
  const ecosystemDir = join(dataDir, 'ecosystem');
  const trustStorePath = join(dataDir, 'plugin-trust.json');
  const installDir = join(ecosystemDir, 'bundles', 'plugin', id);
  mkdirSync(installDir, { recursive: true });
  mkdirSync(join(ecosystemDir, 'installed'), { recursive: true });

  const manifest = {
    schemaVersion: 1,
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    description: `Test plugin ${id}`,
    kind: 'plugin',
    author: 'test',
    entry: 'index.js',
    capabilities: {
      runtime: ['register.command', 'register.tool'],
      tools: [],
      hooks: [],
      configDomains: [],
      channels: [],
    },
  };
  writeFileSync(join(installDir, 'goodvibes-bundle.json'), JSON.stringify(manifest, null, 2), 'utf8');
  writeFileSync(join(installDir, 'index.js'), code, 'utf8');
  writeFileSync(
    join(ecosystemDir, 'installed', `plugin-${id}.json`),
    JSON.stringify(
      {
        id,
        kind: 'plugin',
        version: '1.0.0',
        installDir,
        installedAt: Date.now(),
        source: { kind: 'file', location: installDir, sha256: '0'.repeat(64) },
      },
      null,
      2,
    ),
    'utf8',
  );

  const trustStore = new PluginTrustStore(trustStorePath);
  trustStore.setTrust(id, 'limited', {
    kind: 'plugin',
    pluginDir: installDir,
    mainFile: 'index.js',
  });
  return installDir;
}

describe('Daemon plugin SQLite KV persistence & opt-in live dev hot reload', () => {
  test('persists plugin api.storage across daemon restarts, isolates plugins, keeps values as they are, clears on uninstall, and takes large values', async () => {
    const dataDir = makeTmp('gv-daemon-kv-');
    const token = 'test-kv-token';

    const kvCode = (cmdPrefix: string) => `
      exports.activate = function(api) {
        api.registerCommand('${cmdPrefix}-set', 'Set KV', async (args) => {
          const parsed = JSON.parse(args);
          await api.storage.set(parsed.key, parsed.value);
          return 'saved';
        });
        api.registerCommand('${cmdPrefix}-get', 'Get KV', async (args) => {
          return await api.storage.get(args);
        });
        api.registerCommand('${cmdPrefix}-list', 'List KV', async (args) => {
          return await api.storage.list(args || undefined);
        });
        api.registerCommand('${cmdPrefix}-del', 'Del KV', async (args) => {
          return await api.storage.delete(args);
        });
      };
    `;

    installLocalLimitedPlugin(dataDir, 'kv-alpha', kvCode('alpha'));
    installLocalLimitedPlugin(dataDir, 'kv-beta', kvCode('beta'));

    // Boot 1: write values from alpha, read them back whole, verify beta isolation
    const daemon1 = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      token,
    });
    try {
      const secretCanary = ['gv-vault', 'canary', '99887766'].join('-');
      daemon1.secrets.set('openai.apiKey', secretCanary, 'daemon-needed');

      const setRes = await callRpc(daemon1.url, token, 'plugins.invokeCommand', {
        name: 'alpha-set',
        args: JSON.stringify({ key: 'profile', value: { count: 7, note: `token=${secretCanary}` } }),
      });
      expect(setRes.ok).toBe(true);

      const getAlpha = await callRpc<{ readonly result: { readonly count: number; readonly note: string } }>(
        daemon1.url,
        token,
        'plugins.invokeCommand',
        { name: 'alpha-get', args: 'profile' },
      );
      expect(getAlpha.ok).toBe(true);
      expect(getAlpha.result?.result).toEqual({ count: 7, note: `token=${secretCanary}` });

      // Cross-plugin isolation: beta cannot read, list, or delete alpha's keys
      const getBeta = await callRpc<{ readonly result: unknown }>(daemon1.url, token, 'plugins.invokeCommand', {
        name: 'beta-get',
        args: 'profile',
      });
      expect(getBeta.ok).toBe(true);
      expect(getBeta.result?.result).toBeUndefined();

      const listBeta = await callRpc<{ readonly result: readonly string[] }>(
        daemon1.url,
        token,
        'plugins.invokeCommand',
        { name: 'beta-list', args: '' },
      );
      expect(listBeta.ok).toBe(true);
      expect(listBeta.result?.result).toEqual([]);

      const delBeta = await callRpc<{ readonly result: boolean }>(daemon1.url, token, 'plugins.invokeCommand', {
        name: 'beta-del',
        args: 'profile',
      });
      expect(delBeta.ok).toBe(true);
      expect(delBeta.result?.result).toBe(false);
    } finally {
      await daemon1.stop();
    }

    // Boot 2: restart daemon against same SQLite DB -> value persists, and uninstall clears KV
    const daemon2 = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      token,
    });
    try {
      const persisted = await callRpc<{ readonly result: { readonly count: number } }>(
        daemon2.url,
        token,
        'plugins.invokeCommand',
        { name: 'alpha-get', args: 'profile' },
      );
      expect(persisted.ok).toBe(true);
      expect(persisted.result?.result.count).toBe(7);

      const uninstallRes = await callRpc(daemon2.url, token, 'plugins.bundles.uninstall', {
        id: 'kv-alpha',
        kind: 'plugin',
      });
      expect(uninstallRes.ok).toBe(true);
      expect(await daemon2.sink.pluginValues.list('kv-alpha')).toEqual([]);
    } finally {
      await daemon2.stop();
    }

    // A large value is stored in pieces: a new one takes the place of the old one whole, and none of them is left over.
    const sink = new EventSink(join(dataDir, 'goodvibes.db'));
    try {
      const values = sink.pluginValues;
      const large = (byte: number): Uint8Array<ArrayBuffer> => new Uint8Array(1_000_000).fill(byte);
      await values.set('large-plug', 'state', large(1));
      const [, read] = await Promise.all([values.set('large-plug', 'state', large(2)), values.get('large-plug', 'state')]);
      expect(read).toEqual(large(2));
      await values.set('large-plug', 'state', '"small"');
      expect(await values.get('large-plug', 'state')).toBe('"small"');
      await values.set('large-plug', 'other', large(3));
      await values.clear('large-plug');
      expect(await values.list('large-plug')).toEqual([]);
    } finally {
      sink.close();
    }
    const db = new Database(join(dataDir, 'goodvibes.db'), { readonly: true });
    try {
      expect(db.query('SELECT count(*) AS pieces FROM plugin_kv_pieces').get()).toEqual({ pieces: 0 });
    } finally {
      db.close();
    }
  });

  test('opt-in plugins.devHotReload setting watches local dev plugin files and broadcasts plugin.changed over WebSocket', async () => {
    const dataDir = makeTmp('gv-daemon-hotreload-');
    const token = 'test-hotreload-token';

    const pluginDir = installLocalLimitedPlugin(
      dataDir,
      'live-dev',
      `
        exports.activate = function(api) {
          api.registerCommand('live-ver', 'Version', () => 'v1');
        };
      `,
    );

    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      token,
    });

    try {
      // Disabled by default (strictly opt-in)
      expect(daemon.pluginHost.devHotReloadEnabled).toBe(false);

      const v1Res = await callRpc<{ readonly result: string }>(daemon.url, token, 'plugins.invokeCommand', {
        name: 'live-ver',
        args: '',
      });
      expect(v1Res.ok).toBe(true);
      expect(v1Res.result?.result).toBe('v1');

      // Connect WS client to observe live `plugin.changed` (`reason: 'hot_reload'`) event
      const ticketResp = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const ticketBody = (await ticketResp.json()) as { readonly ok: boolean; readonly ticket: string };
      expect(ticketBody.ok).toBe(true);

      const ws = new WebSocket(daemon.wsUrl, ['goodvibes-v4', `gv-ticket.${ticketBody.ticket}`]);
      let resolveHotReloadEvt!: (ev: Record<string, unknown>) => void;
      const hotReloadEvtPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveHotReloadEvt = resolve;
      });

      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => ws.send(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
        ws.onmessage = (msg) => {
          const frame = JSON.parse(String(msg.data)) as Record<string, unknown>;
          if (frame['kind'] === 'snapshot') {
            resolve();
            return;
          }
          if (frame['kind'] === 'event') {
            const env = (frame['envelope'] ?? frame['event']) as Record<string, unknown> | undefined;
            const inner = (env?.['event'] ?? env) as Record<string, unknown> | undefined;
            if (inner && inner['type'] === 'plugin.changed' && inner['reason'] === 'hot_reload') {
              resolveHotReloadEvt(inner);
            }
          }
        };
        ws.onerror = () => reject(new Error('WS connect failed'));
      });

      try {
        // Opt in live via settings.set -> immediately activates dev hot reload watcher
        const toggleOn = await callRpc(daemon.url, token, 'settings.set', {
          key: 'plugins.devHotReload',
          value: true,
        });
        expect(toggleOn.ok).toBe(true);
        expect(daemon.pluginHost.devHotReloadEnabled).toBe(true);

        // Edit plugin source on disk -> triggers debounced reload + WS broadcast
        writeFileSync(
          join(pluginDir, 'index.js'),
          `
            exports.activate = function(api) {
              api.registerCommand('live-ver', 'Version', () => 'v2-hot-reloaded');
            };
          `,
          'utf8',
        );

        const evt = await hotReloadEvtPromise;
        expect(evt['type']).toBe('plugin.changed');
        expect(evt['reason']).toBe('hot_reload');
        expect(evt['pluginId']).toBe('live-dev');

        const v2Res = await callRpc<{ readonly result: string }>(daemon.url, token, 'plugins.invokeCommand', {
          name: 'live-ver',
          args: '',
        });
        expect(v2Res.ok).toBe(true);
        expect(v2Res.result?.result).toBe('v2-hot-reloaded');

        // Opt back out live via settings.set -> closes watcher cleanly
        const toggleOff = await callRpc(daemon.url, token, 'settings.set', {
          key: 'plugins.devHotReload',
          value: false,
        });
        expect(toggleOff.ok).toBe(true);
        expect(daemon.pluginHost.devHotReloadEnabled).toBe(false);
      } finally {
        ws.close();
      }
    } finally {
      await daemon.stop();
    }
  });
});
