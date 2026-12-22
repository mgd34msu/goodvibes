import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildUstarTar,
  installVerifiedBundle,
  unpackBundleArchive,
} from './bundles.ts';
import { PluginRuntimeHost } from './host.ts';
import { PluginTrustStore, type PluginCapability } from './trust.ts';
import { runWithPluginWorkspaceRoot } from './workspace-context.ts';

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

function installTrustedPlugin(params: {
  readonly ecosystemDir: string;
  readonly trustStorePath: string;
  readonly id: string;
  readonly runtimeCapabilities: readonly PluginCapability[];
  readonly tools: readonly string[];
  readonly hooks?: readonly string[] | undefined;
  readonly code: string;
}): void {
  const manifest = {
    schemaVersion: 1,
    id: params.id,
    name: `Plugin ${params.id}`,
    version: '1.0.0',
    description: 'Workspace scoping regression plugin',
    kind: 'plugin',
    author: 'test-author',
    entry: 'index.js',
    capabilities: {
      runtime: params.runtimeCapabilities,
      tools: params.tools,
      hooks: params.hooks ?? [],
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
    ecosystemDir: params.ecosystemDir,
    unpacked,
    sha256,
    source: { kind: 'file', location: `/tmp/${params.id}.tar`, sha256 },
    trustTier: 'untrusted',
  });
  const trustStore = new PluginTrustStore(params.trustStorePath);
  trustStore.setTrust(params.id, 'trusted', {
    kind: 'plugin',
    pluginDir: receipt.installDir,
    mainFile: 'index.js',
    grantedBy: 'operator',
    codeVerified: false,
    operatorConfirmed: true,
  });
}

describe('PluginRuntimeHost per-session workspace root scoping (Worker thread)', () => {
  test('isolates api.fs.* and api.exec across Project A and Project B for tools, commands, hooks, gateway methods, panels, and concurrent worker calls', async () => {
    const root = makeTempDir('gv-plugin-ws-scope-');
    const ecosystemDir = join(root, 'ecosystem');
    const trustStorePath = join(root, 'plugin-trust.json');
    const projectA = join(root, 'project-a');
    const projectB = join(root, 'project-b');
    mkdirSync(ecosystemDir, { recursive: true });
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });

    writeFileSync(join(projectA, 'marker.txt'), 'MARKER_A', 'utf8');
    writeFileSync(join(projectB, 'marker.txt'), 'MARKER_B', 'utf8');

    installTrustedPlugin({
      ecosystemDir,
      trustStorePath,
      id: 'ws-scope-plugin',
      runtimeCapabilities: [
        'register.tool',
        'register.command',
        'register.hook',
        'register.gateway',
        'register.panel',
        'filesystem.read',
        'filesystem.write',
        'shell.exec',
        'network.outbound',
      ],
      tools: ['ws_probe'],
      hooks: ['pre-turn'],
      code: `exports.activate = function(api) {
        api.registerTool(
          'ws_probe',
          {
            type: 'object',
            properties: {
              tag: { type: 'string' },
            },
          },
          async function(args) {
            const tag = typeof args.tag === 'string' ? args.tag : 'default';
            const marker = await api.fs.readText('marker.txt');
            const outFile = 'out-' + tag + '.txt';
            await api.fs.writeText(outFile, marker + ':' + tag);
            const execRes = await api.exec('pwd', []);
            const entries = await api.fs.listDir('.');
            return {
              marker,
              outFile,
              pwd: execRes.stdout.trim(),
              hasOutFile: entries.includes(outFile),
            };
          },
          { description: 'Probe active workspace root', riskClass: 'exec' },
        );

        api.registerCommand('ws-cmd', 'Read workspace marker via command', async function(_args, cmdCtx) {
          const marker = await api.fs.readText('marker.txt');
          await api.fs.writeText('cmd-marker.txt', 'cmd:' + marker);
          cmdCtx.print('marker=' + marker);
          return { marker, cmdWorkspaceRoot: cmdCtx.workspaceRoot };
        });

        api.registerHook('pre-turn', {
          type: 'callback',
          callback: async function() {
            const marker = await api.fs.readText('marker.txt');
            return { marker };
          },
        });

        api.registerGatewayMethod({ id: 'ws.check', method: 'ws.check', access: 'operator', transport: ['internal'] }, async function() {
          const marker = await api.fs.readText('marker.txt');
          return { marker };
        });

        api.registerPanel({
          id: 'ws-panel',
          title: 'Workspace Panel',
          render: async function() {
            const marker = await api.fs.readText('marker.txt');
            return 'panel:' + marker;
          },
          onAction: async function(actionId) {
            const marker = await api.fs.readText('marker.txt');
            return { actionId, marker };
          },
        });
      };`,
    });

    // Intentionally point the global fallback workspace root at Project B to prove
    // Project A invocations NEVER leak into the default/most-recent project!
    const host = new PluginRuntimeHost({
      ecosystemDir,
      trustStorePath,
      useWorker: true,
      getWorkspaceRoot: () => projectB,
      resolveSessionWorkspaceRoot: (sessionId) => {
        if (sessionId === 'sess-a') return projectA;
        if (sessionId === 'sess-b') return projectB;
        return undefined;
      },
      allowThirdPartyPlugins: true,
      allowUnverifiedTrusted: false,
      callbacks: {},
    });

    try {
      const statuses = await host.loadAll();
      expect(statuses.find((s) => s.id === 'ws-scope-plugin')?.state).toBe('active');

      const tool = host.listTools().find((t) => t.name === 'ws_probe');
      expect(tool).toBeDefined();

      // 1. Tool execution scoped to Project A via `cwd`
      const resA = (await tool!.execute({ tag: 'a' }, { cwd: projectA, sessionId: 'sess-a' })) as {
        readonly marker: string;
        readonly pwd: string;
        readonly hasOutFile: boolean;
      };
      expect(resA.marker).toBe('MARKER_A');
      expect(realpathSync(resA.pwd)).toBe(realpathSync(projectA));
      expect(resA.hasOutFile).toBe(true);
      expect(readFileSync(join(projectA, 'out-a.txt'), 'utf8')).toBe('MARKER_A:a');
      expect(existsSync(join(projectB, 'out-a.txt'))).toBe(false);

      // 2. Tool execution scoped to Project B via `cwd`
      const resB = (await tool!.execute({ tag: 'b' }, { cwd: projectB, sessionId: 'sess-b' })) as {
        readonly marker: string;
        readonly pwd: string;
        readonly hasOutFile: boolean;
      };
      expect(resB.marker).toBe('MARKER_B');
      expect(realpathSync(resB.pwd)).toBe(realpathSync(projectB));
      expect(resB.hasOutFile).toBe(true);
      expect(readFileSync(join(projectB, 'out-b.txt'), 'utf8')).toBe('MARKER_B:b');
      expect(existsSync(join(projectA, 'out-b.txt'))).toBe(false);

      // 3. Concurrent interleaved invocations on the SAME Worker thread isolate cleanly
      const [concA, concB] = (await Promise.all([
        tool!.execute({ tag: 'conc-a' }, { cwd: projectA, sessionId: 'sess-a' }),
        tool!.execute({ tag: 'conc-b' }, { cwd: projectB, sessionId: 'sess-b' }),
      ])) as [
        { readonly marker: string; readonly pwd: string },
        { readonly marker: string; readonly pwd: string },
      ];
      expect(concA.marker).toBe('MARKER_A');
      expect(realpathSync(concA.pwd)).toBe(realpathSync(projectA));
      expect(concB.marker).toBe('MARKER_B');
      expect(realpathSync(concB.pwd)).toBe(realpathSync(projectB));
      expect(readFileSync(join(projectA, 'out-conc-a.txt'), 'utf8')).toBe('MARKER_A:conc-a');
      expect(existsSync(join(projectB, 'out-conc-a.txt'))).toBe(false);
      expect(readFileSync(join(projectB, 'out-conc-b.txt'), 'utf8')).toBe('MARKER_B:conc-b');
      expect(existsSync(join(projectA, 'out-conc-b.txt'))).toBe(false);

      // 4. Command resolved by `sessionId` (without explicit workspaceRoot) targets Project A
      const cmdRes = await host.invokeCommand('ws-cmd', '', { sessionId: 'sess-a' });
      expect(cmdRes.result).toEqual({ marker: 'MARKER_A', cmdWorkspaceRoot: projectA });
      expect(cmdRes.output).toEqual(['marker=MARKER_A']);
      expect(readFileSync(join(projectA, 'cmd-marker.txt'), 'utf8')).toBe('cmd:MARKER_A');
      expect(existsSync(join(projectB, 'cmd-marker.txt'))).toBe(false);

      // 5. Hook resolved by `sessionId` targets Project A
      const hookBySession = await host.runHooks('pre-turn', { sessionId: 'sess-a' });
      expect(hookBySession.invoked).toBe(1);
      expect(hookBySession.results[0]?.result).toEqual({ marker: 'MARKER_A' });

      // 6. Panel render & action resolved by `sessionId` target Project A
      const panelRendered = await host.renderPanel('ws-panel', 80, 24, { sessionId: 'sess-a' });
      expect(panelRendered.content).toBe('panel:MARKER_A');
      const panelAction = await host.invokePanelAction('ws-panel', 'check', {}, { sessionId: 'sess-a' });
      expect(panelAction.result).toEqual({ actionId: 'check', marker: 'MARKER_A' });

      // 7. Gateway method scoped via `runWithPluginWorkspaceRoot` targets Project A
      const gwMethod = host.listGatewayMethods().find((g) => g.method === 'ws.check');
      expect(gwMethod).toBeDefined();
      const gwRes = await runWithPluginWorkspaceRoot(projectA, () => gwMethod!.invoke({}));
      expect(gwRes).toEqual({ marker: 'MARKER_A' });
    } finally {
      host.dispose();
    }
  });
});
