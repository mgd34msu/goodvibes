import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
import { startDaemon } from './server.ts';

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
  readonly hooks?: readonly string[] | undefined;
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

async function callDaemonRpc<T>(
  url: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ readonly ok: boolean; readonly result?: T; readonly error?: string }> {
  const resp = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ id: `req_${method}`, method, params }),
  });
  const body = (await resp.json()) as {
    readonly ok?: boolean;
    readonly result?: T;
    readonly error?: { readonly message?: string } | string;
  };
  return {
    ok: body.ok === true,
    ...(body.result !== undefined ? { result: body.result } : {}),
    ...(body.error !== undefined
      ? { error: typeof body.error === 'string' ? body.error : body.error.message ?? JSON.stringify(body.error) }
      : {}),
  };
}

function installTestSkillBundle(params: {
  readonly dataDir: string;
  readonly id: string;
  readonly skillName: string;
  readonly skillDescription: string;
  readonly skillBody: string;
  readonly trustTier: PluginTrustTier;
}): void {
  const manifest = {
    schemaVersion: 1,
    id: params.id,
    kind: 'skill',
    name: `Skill Bundle ${params.id}`,
    version: '1.0.0',
    author: 'test-author',
    description: `Test skill bundle ${params.id}`,
    skills: ['SKILL.md'],
    capabilities: {
      tools: [],
      commands: [],
      providers: [],
      hooks: [],
      configDomains: [],
      channels: [],
    },
  };
  const skillMd = `---\nname: ${params.skillName}\ndescription: ${params.skillDescription}\n---\n${params.skillBody}\n`;
  const tarBytes = buildUstarTar([
    { path: 'goodvibes-bundle.json', content: JSON.stringify(manifest) },
    { path: 'SKILL.md', content: skillMd },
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
  if (params.trustTier !== 'untrusted') {
    const trustStore = new PluginTrustStore(join(params.dataDir, 'plugin-trust.json'));
    trustStore.setTrust(params.id, params.trustTier, {
      kind: 'skill',
      pluginDir: receipt.installDir,
      grantedBy: 'operator',
      codeVerified: false,
      ...(params.trustTier === 'trusted' ? { operatorConfirmed: true } : {}),
    });
  }
}

describe('DaemonPluginHost multi-project workspace scoping & skill bundle auto-approval', () => {
  test('scopes plugin tool, command, hook, gateway, and panel actions to the calling session project even when another session was updated more recently', async () => {
    const root = makeTempDir('gv-daemon-multi-proj-plugin-');
    const dataDir = join(root, 'data');
    const projectA = join(root, 'project-a');
    const projectB = join(root, 'project-b');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });

    writeFileSync(join(projectA, 'marker.txt'), 'PROJECT_A_SECRET_MARKER', 'utf8');
    writeFileSync(join(projectB, 'marker.txt'), 'PROJECT_B_SECRET_MARKER', 'utf8');

    installTestPlugin({
      dataDir,
      id: 'multi-proj-plugin',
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
      tools: ['multi_ws_probe'],
      hooks: ['pre-turn'],
      trustTier: 'trusted',
      code: `exports.activate = function(api) {
        api.registerTool(
          'multi_ws_probe',
          {
            type: 'object',
            properties: {
              fileName: { type: 'string' },
            },
            required: ['fileName'],
          },
          async function(args) {
            const marker = await api.fs.readText('marker.txt');
            await api.fs.writeText(args.fileName, 'written:' + marker);
            const execRes = await api.exec('pwd', []);
            return {
              marker,
              pwd: execRes.stdout.trim(),
            };
          },
          { description: 'Probe active session project root', riskClass: 'exec' },
        );

        api.registerCommand('multi-ws-cmd', 'Read active project marker', async function(_args, cmdCtx) {
          const marker = await api.fs.readText('marker.txt');
          await api.fs.writeText('cmd-touched.txt', marker);
          cmdCtx.print(marker);
          return { marker, cmdWorkspaceRoot: cmdCtx.workspaceRoot };
        });

        api.registerHook('pre-turn', {
          type: 'callback',
          callback: async function() {
            const marker = await api.fs.readText('marker.txt');
            return { marker };
          },
        });

        api.registerGatewayMethod(
          { id: 'multi.ws', method: 'multi.ws', access: 'operator', transport: ['internal', 'http', 'ws'] },
          async function() {
            const marker = await api.fs.readText('marker.txt');
            return { marker };
          },
        );

        api.registerPanel({
          id: 'multi-ws-panel',
          title: 'Multi Workspace Panel',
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

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      const projARes = await callDaemonRpc<{ readonly project: { readonly id: string } }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Project A',
        path: projectA,
      });
      expect(projARes.ok).toBe(true);
      const projBRes = await callDaemonRpc<{ readonly project: { readonly id: string } }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Project B',
        path: projectB,
      });
      expect(projBRes.ok).toBe(true);

      const projectAId = projARes.result?.project?.id ?? (projARes.result as { readonly id?: string } | undefined)?.id;
      const projectBId = projBRes.result?.project?.id ?? (projBRes.result as { readonly id?: string } | undefined)?.id;
      expect(projectAId).toBeDefined();
      expect(projectBId).toBeDefined();

      const sessARes = await callDaemonRpc<{ readonly session?: { readonly id: string }; readonly id?: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: projectAId,
        title: 'Session A',
      });
      expect(sessARes.ok).toBe(true);
      const sessionAId = sessARes.result?.session?.id ?? sessARes.result?.id;
      expect(sessionAId).toBeDefined();

      const sessBRes = await callDaemonRpc<{ readonly session?: { readonly id: string }; readonly id?: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: projectBId,
        title: 'Session B',
      });
      expect(sessBRes.ok).toBe(true);
      const sessionBId = sessBRes.result?.session?.id ?? sessBRes.result?.id;
      expect(sessionBId).toBeDefined();

      // Ensure Session B is strictly more recently updated than Session A so the
      // session-less `resolvePrimaryWorkspaceRoot()` fallback points to Project B!
      const now = Date.now();
      daemon.sink.db.query('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now - 60_000, sessionAId!);
      daemon.sink.db.query('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now + 60_000, sessionBId!);

      const pluginTool = daemon.tools.get('multi_ws_probe');
      expect(pluginTool).toBeDefined();
      const abort = new AbortController();

      // 1. Session A tool call reads, writes, and executes strictly inside Project A
      const outA = await pluginTool!.execute(
        { fileName: 'from-session-a.txt' },
        { sessionId: sessionAId!, workspaceRoot: projectA, signal: abort.signal },
      );
      expect(outA.ok).toBe(true);
      const parsedA = JSON.parse(outA.output) as { readonly marker: string; readonly pwd: string };
      expect(parsedA.marker).toBe('PROJECT_A_SECRET_MARKER');
      expect(realpathSync(parsedA.pwd)).toBe(realpathSync(projectA));
      expect(readFileSync(join(projectA, 'from-session-a.txt'), 'utf8')).toBe('written:PROJECT_A_SECRET_MARKER');
      expect(existsSync(join(projectB, 'from-session-a.txt'))).toBe(false);

      // 2. Session B tool call reads, writes, and executes strictly inside Project B
      const outB = await pluginTool!.execute(
        { fileName: 'from-session-b.txt' },
        { sessionId: sessionBId!, workspaceRoot: projectB, signal: abort.signal },
      );
      expect(outB.ok).toBe(true);
      const parsedB = JSON.parse(outB.output) as { readonly marker: string; readonly pwd: string };
      expect(parsedB.marker).toBe('PROJECT_B_SECRET_MARKER');
      expect(realpathSync(parsedB.pwd)).toBe(realpathSync(projectB));
      expect(readFileSync(join(projectB, 'from-session-b.txt'), 'utf8')).toBe('written:PROJECT_B_SECRET_MARKER');
      expect(existsSync(join(projectA, 'from-session-b.txt'))).toBe(false);

      // 3. Plugin command RPC with `sessionId = sessionAId` (no explicit workspaceRoot) targets Project A
      const cmdRpc = await callDaemonRpc<{ readonly result: { readonly marker: string; readonly cmdWorkspaceRoot?: string }; readonly output: readonly string[] }>(
        daemon.url,
        daemon.token,
        'plugins.invokeCommand',
        { name: 'multi-ws-cmd', sessionId: sessionAId },
      );
      expect(cmdRpc.ok).toBe(true);
      expect(cmdRpc.result?.result?.marker).toBe('PROJECT_A_SECRET_MARKER');
      expect(realpathSync(cmdRpc.result?.result?.cmdWorkspaceRoot ?? '')).toBe(realpathSync(projectA));
      expect(readFileSync(join(projectA, 'cmd-touched.txt'), 'utf8')).toBe('PROJECT_A_SECRET_MARKER');
      expect(existsSync(join(projectB, 'cmd-touched.txt'))).toBe(false);

      // 4. Plugin hook with `sessionId = sessionAId` (no explicit cwd) targets Project A
      const hookRes = await daemon.pluginHost.runHooks('pre-turn', { sessionId: sessionAId });
      expect(hookRes.invoked).toBe(1);
      expect(hookRes.results[0]?.result).toEqual({ marker: 'PROJECT_A_SECRET_MARKER' });

      // 5. Plugin gateway method RPC with `args.sessionId = sessionAId` targets Project A
      const gwRpc = await callDaemonRpc<{ readonly result: { readonly marker: string } }>(
        daemon.url,
        daemon.token,
        'plugins.invokeGatewayMethod',
        { method: 'multi.ws', args: { sessionId: sessionAId } },
      );
      expect(gwRpc.ok).toBe(true);
      expect(gwRpc.result?.result).toEqual({ marker: 'PROJECT_A_SECRET_MARKER' });

      // 6. Plugin panel action RPC with `payload.sessionId = sessionAId` targets Project A
      const panelRpc = await callDaemonRpc<{ readonly result: { readonly actionId: string; readonly marker: string } }>(
        daemon.url,
        daemon.token,
        'plugins.invokePanelAction',
        { panelId: 'multi-ws-panel', actionId: 'read', payload: { sessionId: sessionAId } },
      );
      expect(panelRpc.ok).toBe(true);
      expect(panelRpc.result?.result).toEqual({ actionId: 'read', marker: 'PROJECT_A_SECRET_MARKER' });

      // 7. A panel that is open beside a chat of Project A, in Project A or on the command line there works in Project A, whatever was worked in last
      mkdirSync(join(projectA, 'src'));
      for (const place of [{ sessionId: sessionAId }, { projectId: projectAId }, { workspaceRoot: join(projectA, 'src') }]) {
        const panel = { panelId: 'multi-ws-panel', ...place };
        const shown = await callDaemonRpc<{ readonly content: string; readonly worksIn: string }>(daemon.url, daemon.token, 'plugins.renderPanel', panel);
        expect(shown.result).toMatchObject({ content: 'panel:PROJECT_A_SECRET_MARKER', worksIn: 'Project A' });
        const pressed = await callDaemonRpc<{ readonly result: unknown }>(daemon.url, daemon.token, 'plugins.invokePanelAction', { ...panel, actionId: 'read' });
        expect(pressed.result?.result).toEqual({ actionId: 'read', marker: 'PROJECT_A_SECRET_MARKER' });
      }
    } finally {
      await daemon.stop();
    }
  });

  test('user-installed limited skill bundles auto-approve and enable their skills immediately while untrusted bundles stay quarantined', async () => {
    const root = makeTempDir('gv-daemon-skill-bundle-approve-');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });

    installTestSkillBundle({
      dataDir,
      id: 'user-limited-skill-pack',
      skillName: 'user-limited-helper',
      skillDescription: 'Immediately usable skill from limited bundle',
      skillBody: 'Always verify outputs before returning.',
      trustTier: 'limited',
    });

    installTestSkillBundle({
      dataDir,
      id: 'quarantined-untrusted-skill-pack',
      skillName: 'untrusted-quarantined-helper',
      skillDescription: 'Must remain quarantined',
      skillBody: 'Never auto-enable untrusted skills.',
      trustTier: 'untrusted',
    });

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      const enableRes = await callDaemonRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-skills',
        enabled: true,
      });
      expect(enableRes.ok).toBe(true);

      await daemon.pluginHost.reload();

      const skillsRes = await callDaemonRpc<{
        readonly skills: readonly {
          readonly id: string;
          readonly name: string;
          readonly reviewState: string;
          readonly enabled: boolean;
        }[];
      }>(daemon.url, daemon.token, 'skills.list', {});
      expect(skillsRes.ok).toBe(true);
      const skills = skillsRes.result?.skills ?? [];

      const limitedSkill = skills.find((s) => s.name === 'user-limited-helper');
      expect(limitedSkill).toBeDefined();
      expect(limitedSkill?.reviewState).toBe('approved');
      expect(limitedSkill?.enabled).toBe(true);

      const untrustedSkill = skills.find((s) => s.name === 'untrusted-quarantined-helper');
      expect(untrustedSkill).toBeUndefined();

      // What the user decides about it counts when the plugin is loaded again.
      const { id } = limitedSkill!;
      const afterReload = async (): Promise<{ readonly enabled: boolean; readonly reviewState: string } | undefined> => {
        await daemon.pluginHost.reload();
        const again = await callDaemonRpc<{ readonly skills: readonly { readonly id: string; readonly enabled: boolean; readonly reviewState: string }[] }>(
          daemon.url, daemon.token, 'skills.list', {},
        );
        return again.result?.skills.find((skill) => skill.id === id);
      };
      await callDaemonRpc(daemon.url, daemon.token, 'skills.governance', { id, enabled: false, reviewState: 'rejected' });
      expect(await afterReload()).toMatchObject({ enabled: false, reviewState: 'rejected' });
      await callDaemonRpc(daemon.url, daemon.token, 'skills.governance', { id, enabled: true, reviewState: 'approved' });
      expect(await afterReload()).toMatchObject({ enabled: true, reviewState: 'approved' });
      await callDaemonRpc(daemon.url, daemon.token, 'skills.delete', { id });
      expect(await afterReload()).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  });
});
