import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALL_CAPABILITIES,
  ALL_PLUGIN_CAPABILITIES as TOOLS_ALL_PLUGIN_CAPABILITIES,
  assertNoPluginImportMacros,
  capturePluginDirectorySnapshot,
  HIGH_RISK_CAPABILITIES,
  HIGH_RISK_PLUGIN_CAPABILITIES as TOOLS_HIGH_RISK_PLUGIN_CAPABILITIES,
  LIMITED_ONLY_CAPABILITIES,
  LIMITED_PLUGIN_CAPABILITIES as TOOLS_LIMITED_PLUGIN_CAPABILITIES,
  loadLimitedPluginInSandbox,
  PLUGIN_HOOK_STAGES as TOOLS_PLUGIN_HOOK_STAGES,
  PLUGIN_PANEL_SLOTS as TOOLS_PLUGIN_PANEL_SLOTS,
  SAFE_CAPABILITIES,
  SAFE_PLUGIN_CAPABILITIES as TOOLS_SAFE_PLUGIN_CAPABILITIES,
} from '../../tools-core/src/index.ts';
import {
  ALL_PLUGIN_CAPABILITIES,
  definePlugin,
  HIGH_RISK_PLUGIN_CAPABILITIES,
  LIMITED_PLUGIN_CAPABILITIES,
  PLUGIN_HOOK_STAGES,
  PLUGIN_PANEL_SLOTS,
  SAFE_PLUGIN_CAPABILITIES,
  type PluginAPI,
  type PluginStructuredPanelContent,
} from './index.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('@goodvibes/plugin-sdk parity & QuickJS-WASM virtual module', () => {
  test('runtime & type constants share a single source of truth with @goodvibes/tools-core', () => {
    expect(SAFE_PLUGIN_CAPABILITIES).toBe(TOOLS_SAFE_PLUGIN_CAPABILITIES);
    expect(SAFE_PLUGIN_CAPABILITIES).toBe(SAFE_CAPABILITIES);
    expect(LIMITED_PLUGIN_CAPABILITIES).toBe(TOOLS_LIMITED_PLUGIN_CAPABILITIES);
    expect(LIMITED_PLUGIN_CAPABILITIES).toBe(LIMITED_ONLY_CAPABILITIES);
    expect(HIGH_RISK_PLUGIN_CAPABILITIES).toBe(TOOLS_HIGH_RISK_PLUGIN_CAPABILITIES);
    expect(HIGH_RISK_PLUGIN_CAPABILITIES).toBe(HIGH_RISK_CAPABILITIES);
    expect(ALL_PLUGIN_CAPABILITIES).toBe(TOOLS_ALL_PLUGIN_CAPABILITIES);
    expect(ALL_PLUGIN_CAPABILITIES).toBe(ALL_CAPABILITIES);
    expect(PLUGIN_HOOK_STAGES).toBe(TOOLS_PLUGIN_HOOK_STAGES);
    expect(PLUGIN_PANEL_SLOTS).toBe(TOOLS_PLUGIN_PANEL_SLOTS);

    expect(ALL_PLUGIN_CAPABILITIES).toEqual([
      ...SAFE_PLUGIN_CAPABILITIES,
      ...LIMITED_PLUGIN_CAPABILITIES,
      ...HIGH_RISK_PLUGIN_CAPABILITIES,
    ]);

    const defined = definePlugin({
      name: 'typed-check',
      version: '1.0.0',
      activate(_api: PluginAPI) {
        const sample: PluginStructuredPanelContent = {
          title: 'Sample',
          metrics: [{ label: 'Status', value: 'OK', tone: 'good' }],
        };
        void sample;
      },
    });
    expect(defined.name).toBe('typed-check');
    expect(() => definePlugin({} as Parameters<typeof definePlugin>[0])).toThrow(/activate\(api\)/);
  });

  test('executes a live QuickJS-WASM plugin using real runtime import from "@goodvibes/plugin-sdk"', async () => {
    const dir = makeTmpDir('gv-sdk-live-');
    writeFileSync(
      join(dir, 'index.ts'),
      `import {
        ALL_PLUGIN_CAPABILITIES,
        definePlugin,
        HIGH_RISK_PLUGIN_CAPABILITIES,
        LIMITED_PLUGIN_CAPABILITIES,
        PLUGIN_HOOK_STAGES,
        PLUGIN_PANEL_SLOTS,
        SAFE_PLUGIN_CAPABILITIES,
        type PluginAPI,
      } from '@goodvibes/plugin-sdk';

      let deactivated = false;

      export default definePlugin({
        name: 'sdk-live-plugin',
        version: '1.0.0',
        activate(api: PluginAPI) {
          api.registerTool(
            'sdk_inspect',
            { type: 'object', properties: {} },
            () => ({
              stages: [...PLUGIN_HOOK_STAGES],
              slots: [...PLUGIN_PANEL_SLOTS],
              safeCaps: [...SAFE_PLUGIN_CAPABILITIES],
              limitedCaps: [...LIMITED_PLUGIN_CAPABILITIES],
              highRiskCaps: [...HIGH_RISK_PLUGIN_CAPABILITIES],
              allCaps: [...ALL_PLUGIN_CAPABILITIES],
              frozenStages: Object.isFrozen(PLUGIN_HOOK_STAGES),
              frozenSafeCaps: Object.isFrozen(SAFE_PLUGIN_CAPABILITIES),
              frozenDefinePlugin: Object.isFrozen(definePlugin),
              deactivated,
            }),
          );

          api.registerHook(PLUGIN_HOOK_STAGES[0], {
            type: 'callback',
            callback: (payload) => ({ allow: true, seenStage: PLUGIN_HOOK_STAGES[0], payload }),
          });

          api.registerPanel({
            id: 'sdk-page-panel',
            title: 'SDK Overview',
            slot: 'page',
            description: 'Plugin-owned page surface',
            render: () => ({
              title: 'SDK Overview',
              metrics: [{ label: 'Stages', value: String(PLUGIN_HOOK_STAGES.length), tone: 'good' }],
            }),
          });
        },
        deactivate() {
          deactivated = true;
        },
      });
      `,
      'utf8',
    );

    const instance = await loadLimitedPluginInSandbox({
      pluginId: 'sdk-live-plugin',
      pluginDir: dir,
      entry: 'index.ts',
      trustTier: 'limited',
      declaredCapabilities: ['register.tool', 'register.hook', 'register.panel'],
    });
    try {
      expect(instance.tools.length).toBe(1);
      expect(instance.hooks.length).toBe(1);
      expect(instance.hooks[0]?.pattern).toBe(PLUGIN_HOOK_STAGES[0]);
      expect(instance.panels.length).toBe(1);
      expect(instance.panels[0]?.slot).toBe('page');
      expect(instance.panels[0]?.description).toBe('Plugin-owned page surface');

      const out = (await instance.tools[0]!.execute({})) as Record<string, unknown>;
      expect(out['stages']).toEqual([...PLUGIN_HOOK_STAGES]);
      expect(out['slots']).toEqual([...PLUGIN_PANEL_SLOTS]);
      expect(out['safeCaps']).toEqual([...SAFE_PLUGIN_CAPABILITIES]);
      expect(out['limitedCaps']).toEqual([...LIMITED_PLUGIN_CAPABILITIES]);
      expect(out['highRiskCaps']).toEqual([...HIGH_RISK_PLUGIN_CAPABILITIES]);
      expect(out['allCaps']).toEqual([...ALL_PLUGIN_CAPABILITIES]);
      expect(out['frozenStages']).toBe(true);
      expect(out['frozenSafeCaps']).toBe(true);
      expect(out['frozenDefinePlugin']).toBe(true);

      const panelRes = await instance.panels[0]!.renderStructured(80, 24);
      expect(panelRes.structured?.metrics).toEqual([
        { label: 'Stages', value: String(PLUGIN_HOOK_STAGES.length), tone: 'good' },
      ]);
    } finally {
      await instance.deactivate();
    }

    // Also verify snapshot-mode bundling supports '@goodvibes/plugin-sdk'
    const snapshot = capturePluginDirectorySnapshot(dir, 'index.ts');
    const snapInstance = await loadLimitedPluginInSandbox({
      pluginId: 'sdk-live-plugin-snap',
      pluginDir: dir,
      entry: 'index.ts',
      snapshot,
      trustTier: 'limited',
      declaredCapabilities: ['register.tool', 'register.hook', 'register.panel'],
    });
    try {
      const out = (await snapInstance.tools[0]!.execute({})) as Record<string, unknown>;
      expect(out['stages']).toEqual([...PLUGIN_HOOK_STAGES]);
    } finally {
      snapInstance.dispose();
    }
  });

  test('bare imports and @goodvibes/plugin-sdk subpaths still hard-fail, and codemode still forbids all imports', async () => {
    const disallowedSpecifiers = [
      'fs',
      'node:fs',
      'bun',
      'lodash',
      '@goodvibes/plugin-sdk/extra',
      '@goodvibes/plugin-sdk/index',
    ];

    for (const spec of disallowedSpecifiers) {
      const dir = makeTmpDir('gv-sdk-refuse-');
      writeFileSync(
        join(dir, 'index.ts'),
        `import * as x from '${spec}';\nexport function activate() { return x; }\n`,
        'utf8',
      );
      await expect(
        loadLimitedPluginInSandbox({
          pluginId: 'bad-import-plugin',
          pluginDir: dir,
          entry: 'index.ts',
          trustTier: 'limited',
          declaredCapabilities: [],
        }),
      ).rejects.toThrow(/non-relative specifier|refused/i);

      // Snapshot mode must refuse the exact same specifiers
      const snap = capturePluginDirectorySnapshot(dir, 'index.ts');
      await expect(
        loadLimitedPluginInSandbox({
          pluginId: 'bad-import-plugin-snap',
          pluginDir: dir,
          entry: 'index.ts',
          snapshot: snap,
          trustTier: 'limited',
          declaredCapabilities: [],
        }),
      ).rejects.toThrow(/non-relative specifier|refused/i);
    }

    // Codemode (`forbidAllImportsAndExports: true`) MUST still forbid '@goodvibes/plugin-sdk'
    expect(() =>
      assertNoPluginImportMacros(
        `import { definePlugin } from '@goodvibes/plugin-sdk';\ndefinePlugin({ activate() {} });\n`,
        '.ts',
        'codemode.ts',
        { forbidAllImportsAndExports: true },
      ),
    ).toThrow(/Codemode scripts cannot contain import or export declarations/);
  });
});
