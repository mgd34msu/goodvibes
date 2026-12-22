import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BundleActivationLoader,
  checkMinRuntimeVersion,
  getEmbeddedQuickJsWasmPath,
  parseRuntimeSemver,
  PluginRuntimeHost,
  PluginTrustStore,
} from '../index.ts';

const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('Embedded QuickJS WASM asset & minRuntimeVersion enforcement', () => {
  test('embedded QuickJS WASM asset resolves to a valid WebAssembly binary', () => {
    const wasmPath = getEmbeddedQuickJsWasmPath();
    expect(typeof wasmPath).toBe('string');
    expect(wasmPath.endsWith('.wasm')).toBe(true);
    expect(existsSync(wasmPath)).toBe(true);
    const bytes = readFileSync(wasmPath);
    expect(bytes.byteLength).toBeGreaterThan(64_000);
    // \x00asm\x01\x00\x00\x00 magic + version 1
    expect([...bytes.subarray(0, 8)]).toEqual([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  });

  test('parseRuntimeSemver and checkMinRuntimeVersion enforce semver ordering and fail closed on invalid strings', () => {
    expect(parseRuntimeSemver('4.2.0')).toEqual([4, 2, 0]);
    expect(parseRuntimeSemver('v4.2.1-rc.1')).toEqual([4, 2, 1]);
    expect(parseRuntimeSemver('>=4.1.0')).toEqual([4, 1, 0]);
    expect(parseRuntimeSemver('not-a-version')).toBeNull();

    expect(checkMinRuntimeVersion('4.2.0', undefined).ok).toBe(true);
    expect(checkMinRuntimeVersion('4.2.0', '4.2.0').ok).toBe(true);
    expect(checkMinRuntimeVersion('4.2.0', '4.1.9').ok).toBe(true);
    expect(checkMinRuntimeVersion('4.2.0', '3.9.9').ok).toBe(true);

    const tooNew = checkMinRuntimeVersion('4.2.0', '4.3.0');
    expect(tooNew.ok).toBe(false);
    expect(tooNew.reason).toContain('min_runtime_version_not_met');

    const tooNewPatch = checkMinRuntimeVersion('4.2.0', '4.2.1');
    expect(tooNewPatch.ok).toBe(false);
    expect(tooNewPatch.reason).toContain('min_runtime_version_not_met');

    const badSpec = checkMinRuntimeVersion('4.2.0', 'invalid');
    expect(badSpec.ok).toBe(false);
    expect(badSpec.reason).toContain('invalid_min_runtime_version');
  });

  test('PluginRuntimeHost quarantines plugins whose minRuntimeVersion exceeds runtimeVersion and activates compatible ones', async () => {
    const root = makeTmp('gv-min-rt-plugin-');
    const ecosystemDir = join(root, 'ecosystem');
    const trustStorePath = join(root, 'plugin-trust.json');
    mkdirSync(join(ecosystemDir, 'installed'), { recursive: true });

    const installPlugin = (id: string, minRuntimeVersion: string): void => {
      const dir = join(ecosystemDir, 'bundles', 'plugin', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'goodvibes-bundle.json'),
        JSON.stringify({
          schemaVersion: 1,
          id,
          name: `Plugin ${id}`,
          version: '1.0.0',
          description: 'Runtime version check plugin',
          kind: 'plugin',
          author: 'test',
          entry: 'index.js',
          minRuntimeVersion,
          capabilities: { runtime: ['register.command'], tools: [], hooks: [], configDomains: [], channels: [] },
        }),
        'utf8',
      );
      writeFileSync(
        join(dir, 'index.js'),
        `exports.activate = function(api) { api.registerCommand('${id}-cmd', 'test', () => 'ok'); };`,
        'utf8',
      );
      writeFileSync(
        join(ecosystemDir, 'installed', `plugin-${id}.json`),
        JSON.stringify({
          id,
          kind: 'plugin',
          version: '1.0.0',
          installDir: dir,
          installedAt: Date.now(),
          source: { kind: 'file', location: dir, sha256: '0'.repeat(64) },
        }),
        'utf8',
      );
      const trustStore = new PluginTrustStore(trustStorePath);
      trustStore.setTrust(id, 'limited', { kind: 'plugin', pluginDir: dir, mainFile: 'index.js' });
    };

    installPlugin('compat-plugin', '4.0.0');
    installPlugin('future-plugin', '99.0.0');
    installPlugin('badver-plugin', 'bogus-semver');

    const host = new PluginRuntimeHost({
      ecosystemDir,
      trustStorePath,
      runtimeVersion: '4.2.0',
      allowThirdPartyPlugins: true,
      callbacks: {},
    });
    try {
      const statuses = await host.reload();
      const byId = new Map(statuses.map((s) => [s.id, s]));
      expect(byId.get('compat-plugin')?.state).toBe('active');
      expect(byId.get('future-plugin')?.state).toBe('quarantined');
      expect(byId.get('future-plugin')?.reason).toContain('min_runtime_version_not_met');
      expect(byId.get('badver-plugin')?.state).toBe('quarantined');
      expect(byId.get('badver-plugin')?.reason).toContain('invalid_min_runtime_version');
    } finally {
      await host.dispose();
    }
  });

  test('BundleActivationLoader quarantines non-plugin skill bundles whose minRuntimeVersion exceeds runtimeVersion', async () => {
    const root = makeTmp('gv-min-rt-bundle-');
    const ecosystemDir = join(root, 'ecosystem');
    const trustStorePath = join(root, 'plugin-trust.json');
    mkdirSync(join(ecosystemDir, 'installed'), { recursive: true });

    const installSkill = (id: string, minRuntimeVersion: string): void => {
      const dir = join(ecosystemDir, 'bundles', 'skill', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'goodvibes-bundle.json'),
        JSON.stringify({
          schemaVersion: 1,
          id,
          name: `Skill ${id}`,
          version: '1.0.0',
          description: 'Runtime version check skill',
          kind: 'skill',
          author: 'test',
          minRuntimeVersion,
          capabilities: { runtime: [], tools: [], hooks: [], configDomains: [], channels: [] },
        }),
        'utf8',
      );
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${id}\n---\nDo the thing.\n`, 'utf8');
      writeFileSync(
        join(ecosystemDir, 'installed', `skill-${id}.json`),
        JSON.stringify({
          id,
          kind: 'skill',
          version: '1.0.0',
          installDir: dir,
          installedAt: Date.now(),
          source: { kind: 'file', location: dir, sha256: '0'.repeat(64) },
        }),
        'utf8',
      );
      const trustStore = new PluginTrustStore(trustStorePath);
      trustStore.setTrust(id, 'limited', { kind: 'skill', pluginDir: dir, mainFile: 'SKILL.md' });
    };

    installSkill('compat-skill', '4.1.0');
    installSkill('future-skill', '5.0.0');

    const loader = new BundleActivationLoader({
      ecosystemDir,
      trustStorePath,
      runtimeVersion: '4.2.0',
      allowThirdPartyPlugins: true,
    });
    try {
      const statuses = await loader.reload();
      const byId = new Map(statuses.map((s) => [s.id, s]));
      expect(byId.get('compat-skill')?.state).toBe('active');
      expect(byId.get('future-skill')?.state).toBe('quarantined');
      expect(byId.get('future-skill')?.reason).toContain('min_runtime_version_not_met');
    } finally {
      await loader.dispose();
    }
  });

  test('PluginRuntimeHost enforces minRuntimeVersion declared in manifest.json even when omitted or looser in goodvibes-bundle.json', async () => {
    const root = makeTmp('gv-min-rt-manifest-');
    const ecosystemDir = join(root, 'ecosystem');
    const trustStorePath = join(root, 'plugin-trust.json');
    mkdirSync(join(ecosystemDir, 'installed'), { recursive: true });

    const installWithManifest = (
      id: string,
      opts: { readonly bundleMin?: string; readonly manifestMin: string },
    ): void => {
      const dir = join(ecosystemDir, 'bundles', 'plugin', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'goodvibes-bundle.json'),
        JSON.stringify({
          schemaVersion: 1,
          id,
          name: `Plugin ${id}`,
          version: '1.0.0',
          description: 'Manifest minRuntimeVersion enforcement plugin',
          kind: 'plugin',
          author: 'test',
          entry: 'index.js',
          ...(opts.bundleMin ? { minRuntimeVersion: opts.bundleMin } : {}),
          capabilities: { runtime: ['register.command'], tools: [], hooks: [], configDomains: [], channels: [] },
        }),
        'utf8',
      );
      writeFileSync(
        join(dir, 'manifest.json'),
        JSON.stringify({
          name: id,
          version: '1.0.0',
          description: 'Manifest minRuntimeVersion enforcement plugin',
          main: 'index.js',
          minRuntimeVersion: opts.manifestMin,
          capabilities: ['register.command'],
        }),
        'utf8',
      );
      writeFileSync(
        join(dir, 'index.js'),
        `exports.activate = function(api) { api.registerCommand('${id}-cmd', 'test', () => 'ok'); };`,
        'utf8',
      );
      writeFileSync(
        join(ecosystemDir, 'installed', `plugin-${id}.json`),
        JSON.stringify({
          id,
          kind: 'plugin',
          version: '1.0.0',
          installDir: dir,
          installedAt: Date.now(),
          source: { kind: 'file', location: dir, sha256: '0'.repeat(64) },
        }),
        'utf8',
      );
      const trustStore = new PluginTrustStore(trustStorePath);
      trustStore.setTrust(id, 'limited', { kind: 'plugin', pluginDir: dir, mainFile: 'index.js' });
    };

    installWithManifest('manifest-only-future', { manifestMin: '9.0.0' });
    installWithManifest('manifest-stricter', { bundleMin: '4.0.0', manifestMin: '5.0.0' });
    installWithManifest('manifest-compat', { manifestMin: '4.1.0' });
    installWithManifest('manifest-badver', { manifestMin: 'not-semver' });

    const host = new PluginRuntimeHost({
      ecosystemDir,
      trustStorePath,
      runtimeVersion: '4.2.4',
      allowThirdPartyPlugins: true,
      callbacks: {},
    });
    try {
      const statuses = await host.reload();
      const byId = new Map(statuses.map((s) => [s.id, s]));
      expect(byId.get('manifest-only-future')?.state).toBe('quarantined');
      expect(byId.get('manifest-only-future')?.reason).toContain('min_runtime_version_not_met');
      expect(byId.get('manifest-stricter')?.state).toBe('quarantined');
      expect(byId.get('manifest-stricter')?.reason).toContain('min_runtime_version_not_met');
      expect(byId.get('manifest-compat')?.state).toBe('active');
      expect(byId.get('manifest-badver')?.state).toBe('quarantined');
      expect(byId.get('manifest-badver')?.reason).toContain('invalid_min_runtime_version');
    } finally {
      host.dispose();
    }
  });
});
