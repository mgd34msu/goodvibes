import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { McpToolPinStore } from '@goodvibes/tools-core';
import { runCli, tryInvokePluginSlashCommand } from './cli.ts';
import { parseCliArgs } from './cli-args.ts';
import { handleMcpRepinCommand, handleMcpSubcommand, repinMcpServerOffline } from './cli-mcp-commands.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands, type SlashCommandContext } from './commands.ts';
import { handlePluginSubcommand } from './plugin-command.ts';

const dirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createStubClient(
  handler: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): GoodVibesClient {
  const stub = {
    call: async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
      (await handler(method, params)) as T,
    loadSessionDetail: async () => ({}),
    getState: () => ({
      connection: 'connected' as const,
      cursor: 7,
      permissionMode: 'ask' as const,
      autonomyLevel: 'medium' as const,
      defaultDriver: 'native' as const,
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [],
      approvals: [],
      fleet: [],
      previews: [],
      messagesBySession: {},
      queuedBySession: {},
      checkpointsBySession: {},
      ptyOutputById: {},
      ptyTotalLenById: {},
      thinkingByMessage: {},
      lastUsageBySession: {},
    }),
  };
  return stub as unknown as GoodVibesClient;
}

describe('/reload slash command, mcp repin/oauth, and plugin status/reload', () => {
  test('/reload triggers plugins.reload RPC, refreshes live tools & status, and sanitizes output', async () => {
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());
    const reloadCmd = slashMap.get('reload');
    expect(reloadCmd).toBeDefined();
    expect(reloadCmd?.category).toBe('session');
    expect(reloadCmd?.usage).toBe('/reload');

    const calls: string[] = [];
    let refreshedTools = false;
    let refreshedStatus = false;
    let output = '';

    const client = createStubClient(async (method) => {
      calls.push(method);
      if (method === 'plugins.reload') {
        return { reloaded: ['alpha', 'beta'], failed: [], message: '\x1b[31mhot-swapped\x1b[0m' };
      }
      if (method === 'shell.snapshot') {
        return { cursor: 42, sessions: [{ id: 's1' }], permissionMode: 'ask' };
      }
      return {};
    });

    const ctx: SlashCommandContext = {
      client,
      sessionId: 's1',
      projectId: 'p1',
      cwd: process.cwd(),
      nextCheckpointNum: () => 1,
      write: (text) => { output += text; },
      toggleAgentPane: () => false,
      setSessionId: () => {},
      setTheme: () => {},
      onPluginsReloaded: () => { refreshedTools = true; },
      refreshStatus: () => { refreshedStatus = true; },
      exit: () => {},
    };

    await reloadCmd!.run([], ctx);
    expect(calls).toEqual(['plugins.reload', 'shell.snapshot']);
    expect(refreshedTools).toBe(true);
    expect(refreshedStatus).toBe(true);
    expect(output).toContain('plugins: 2 reloaded');
    expect(output).toContain('hot-swapped');
    expect(output).not.toContain('\x1b[');
    expect(output).toContain('cursor 42');
  });

  test('/reload falls back cleanly if daemon lacks plugins.reload RPC', async () => {
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());
    const reloadCmd = slashMap.get('reload')!;
    let output = '';
    const client = createStubClient(async (method) => {
      if (method === 'plugins.reload') {
        throw new Error('Unknown RPC method: plugins.reload');
      }
      if (method === 'shell.snapshot') {
        return { cursor: 9, sessions: [], permissionMode: 'plan' };
      }
      return {};
    });
    const ctx: SlashCommandContext = {
      client,
      sessionId: 's1',
      projectId: 'p1',
      cwd: process.cwd(),
      nextCheckpointNum: () => 1,
      write: (text) => { output += text; },
      toggleAgentPane: () => false,
      setSessionId: () => {},
      setTheme: () => {},
      exit: () => {},
    };
    await reloadCmd.run([], ctx);
    expect(output).toContain('cursor 9');
    expect(output).toContain('mode plan');
  });

  test('goodvibes mcp repin updates mcp-tool-pins.json offline cleanly with 0o600 and fails closed on corrupt JSON', async () => {
    const dataDir = makeTmp('gv-mcp-repin-');
    const pinPath = join(dataDir, 'mcp-tool-pins.json');
    const store = new McpToolPinStore(pinPath);
    store.verifyOrAutoPin('github', 'https://mcp.example.com/github', [
      { name: 'list_issues', description: 'List issues', inputSchema: { type: 'object' } },
    ]);
    store.verifyOrAutoPin('linear', 'https://mcp.example.com/linear', [
      { name: 'list_tickets', description: 'List tickets', inputSchema: { type: 'object' } },
    ]);

    const res = repinMcpServerOffline(dataDir, 'github');
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('offline');
    expect(res.clearedKeys).toEqual(['github::https://mcp.example.com/github']);
    expect(res.remainingServers).toBe(1);
    expect(existsSync(pinPath)).toBe(true);
    expect(statSync(pinPath).mode & 0o777).toBe(0o600);

    const saved = JSON.parse(readFileSync(pinPath, 'utf8')) as { version: number; servers: Record<string, unknown> };
    expect(Object.keys(saved.servers)).toEqual(['linear::https://mcp.example.com/linear']);

    // Offline CLI usage errors (missing name & path traversal)
    let out = '';
    let err = '';
    const missingCode = await handleMcpRepinCommand({
      serverName: undefined,
      dataDir,
      output: 'text',
      client: null,
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
    });
    expect(missingCode).toBe(2);
    expect(err).toContain('Usage: goodvibes mcp repin <serverName>');

    out = '';
    err = '';
    const badNameCode = await handleMcpRepinCommand({
      serverName: '../evil',
      dataDir,
      output: 'text',
      client: null,
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
    });
    expect(badNameCode).toBe(2);
    expect(err).toContain('Invalid MCP server name');

    // Corrupt pin file fails closed
    writeFileSync(pinPath, '{not valid json', { mode: 0o600 });
    expect(() => repinMcpServerOffline(dataDir, 'linear')).toThrow(/Corrupt MCP tool pin file/);
  });

  test('goodvibes mcp repin and mcp oauth invoke daemon RPCs when connected', async () => {
    const dataDir = makeTmp('gv-mcp-rpc-');
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const client = createStubClient(async (method, params) => {
      calls.push({ method, params });
      if (method === 'mcp.repin') {
        return { status: 'verified', pinnedCount: 4 };
      }
      if (method === 'mcp.servers.list') {
        return {
          servers: [
            { id: 'github', transport: 'http', target: 'https://mcp.github.example/mcp', toolCount: 2 },
          ],
        };
      }
      if (method === 'mcp.oauthStart') {
        return {
          state: 'st_123',
          authorizationUrl: 'https://auth.example.com/authorize?state=st_123',
          issuer: 'https://auth.example.com',
          resource: 'https://mcp.github.example/mcp',
          clientId: 'cli_123',
        };
      }
      return {};
    });

    let out = '';
    let err = '';
    const repinCode = await handleMcpSubcommand({
      parsed: parseCliArgs(['mcp', 'repin', 'github', '--json'], false, dataDir),
      cwd: dataDir,
      dataDir,
      client,
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
    });
    expect(repinCode).toBe(0);
    expect(calls[0]).toEqual({ method: 'mcp.repin', params: { id: 'github', serverName: 'github' } });
    const repinJson = JSON.parse(out) as { ok: boolean; mode: string; pinnedCount: number };
    expect(repinJson.ok).toBe(true);
    expect(repinJson.mode).toBe('daemon');
    expect(repinJson.pinnedCount).toBe(4);

    out = '';
    err = '';
    const oauthCode = await handleMcpSubcommand({
      parsed: parseCliArgs(['mcp', 'oauth', 'github'], false, dataDir),
      cwd: dataDir,
      dataDir,
      client,
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
    });
    expect(oauthCode).toBe(0);
    expect(calls[1]).toEqual({ method: 'mcp.servers.list', params: {} });
    expect(calls[2]).toEqual({
      method: 'mcp.oauthStart',
      params: {
        id: 'github',
        serverUrl: 'https://mcp.github.example/mcp',
        redirectUri: 'http://127.0.0.1:4878/api/mcp/oauth/callback',
      },
    });
    expect(out).toContain('Started MCP OAuth flow for "github"');
    expect(out).toContain('https://auth.example.com/authorize?state=st_123');
    expect(out).toContain('st_123');
    expect(err).toBe('');
  });

  test('goodvibes plugin status and plugin reload invoke plugins.status / plugins.reload RPCs and sanitize display output', async () => {
    const dataDir = makeTmp('gv-plugin-rpc-');
    const calls: string[] = [];
    const callDaemonRpc = async <T>(method: string): Promise<T> => {
      calls.push(method);
      if (method === 'plugins.status') {
        return {
          plugins: [
            { id: 'ext-one', version: '1.2.0', status: '\x1b[32mloaded\x1b[0m', trustTier: 'limited' },
          ],
        } as T;
      }
      if (method === 'plugins.reload') {
        return { reloaded: ['ext-one'], failed: [] } as T;
      }
      return {} as T;
    };

    let out = '';
    let err = '';
    const statusCode = await handlePluginSubcommand({
      subArgs: ['status'],
      cwd: dataDir,
      dataDir,
      output: 'text',
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
      callDaemonRpc,
    });
    expect(statusCode).toBe(0);
    expect(out).toContain('ext-one@1.2.0 [loaded] tier=limited');
    expect(out).not.toContain('\x1b[');
    expect(err).toBe('');

    out = '';
    const reloadCode = await handlePluginSubcommand({
      subArgs: ['reload', '--json'],
      cwd: dataDir,
      dataDir,
      output: 'text',
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
      callDaemonRpc,
    });
    expect(reloadCode).toBe(0);
    const parsedReload = JSON.parse(out) as { ok: boolean; reloaded: string[] };
    expect(parsedReload.ok).toBe(true);
    expect(parsedReload.reloaded).toEqual(['ext-one']);
    expect(calls).toEqual(['plugins.status', 'plugins.reload']);

    // Help docs include new subcommands
    let helpOut = '';
    const mcpHelpCode = await runCli({
      argv: ['help', 'mcp'],
      cwd: dataDir,
      stdout: (s) => { helpOut += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir, dbPath: ':memory:', writeDiscoveryFile: false },
    });
    expect(mcpHelpCode).toBe(0);
    expect(helpOut).toContain('repin');
    expect(helpOut).toContain('oauth');

    let pluginHelpOut = '';
    const pluginHelpCode = await runCli({
      argv: ['plugin', 'help'],
      cwd: dataDir,
      stdout: (s) => { pluginHelpOut += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir, dbPath: ':memory:', writeDiscoveryFile: false },
    });
    expect(pluginHelpCode).toBe(0);
    expect(pluginHelpOut).toContain('goodvibes plugin status');
    expect(pluginHelpOut).toContain('goodvibes plugin reload');
    expect(pluginHelpOut).toContain('goodvibes plugin run|invoke');
    expect(pluginHelpOut).toContain('goodvibes plugin unload');
  });

  test('plugin status reads daemon state field, reload parses plugins array, run/unload invoke daemon RPCs, and unknown slash commands dispatch to plugins.invokeCommand', async () => {
    const dataDir = makeTmp('gv-plugin-full-');
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const callDaemonRpc = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      calls.push({ method, params });
      if (method === 'plugins.status') {
        return {
          allowThirdPartyPlugins: true,
          activeVmCount: 1,
          plugins: [
            { id: 'ok-plug', version: '1.0.0', state: 'active', trustTier: 'limited' },
            { id: 'bad-plug', version: '0.1.0', state: 'quarantined', trustTier: 'untrusted', reason: 'hash mismatch' },
            { id: 'err-plug', version: '0.2.0', state: 'error', trustTier: 'limited', reason: 'syntax error' },
          ],
        } as T;
      }
      if (method === 'plugins.reload') {
        return {
          ok: true,
          activeVmCount: 1,
          plugins: [
            { id: 'ok-plug', state: 'active' },
            { id: 'bad-plug', state: 'quarantined' },
            { id: 'err-plug', state: 'error' },
          ],
        } as T;
      }
      if (method === 'plugins.invokeCommand') {
        return {
          ok: true,
          pluginId: 'ok-plug',
          command: 'greet',
          output: ['\x1b[32mhello from plugin\x1b[0m'],
          result: { greeted: true },
        } as T;
      }
      if (method === 'plugins.unload') {
        return {
          ok: true,
          unloaded: params['id'] ? [String(params['id'])] : ['ok-plug'],
          activeVmCount: 0,
          plugins: [],
        } as T;
      }
      return {} as T;
    };

    let out = '';
    let err = '';
    expect(await handlePluginSubcommand({
      subArgs: ['status'],
      cwd: dataDir,
      dataDir,
      output: 'text',
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
      callDaemonRpc,
    })).toBe(0);
    expect(out).toContain('ok-plug@1.0.0 [active] tier=limited');
    expect(out).toContain('bad-plug@0.1.0 [quarantined] tier=untrusted (hash mismatch)');
    expect(out).toContain('err-plug@0.2.0 [error] tier=limited (syntax error)');
    expect(err).toBe('');

    out = '';
    expect(await handlePluginSubcommand({
      subArgs: ['reload'],
      cwd: dataDir,
      dataDir,
      output: 'text',
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
      callDaemonRpc,
    })).toBe(0);
    expect(out).toContain('Reloaded 1 plugin(s) (1 failed, 1 quarantined).');

    // /reload slash command parses canonical plugins array too
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());
    let slashReloadOut = '';
    await slashMap.get('reload')!.run([], {
      client: createStubClient(async (method) => {
        if (method === 'plugins.reload') {
          return {
            ok: true,
            plugins: [
              { id: 'ok-plug', state: 'active' },
              { id: 'bad-plug', state: 'quarantined' },
            ],
          };
        }
        return { cursor: 12, sessions: [], permissionMode: 'ask' };
      }),
      sessionId: 's1',
      projectId: 'p1',
      cwd: dataDir,
      nextCheckpointNum: () => 1,
      write: (s) => { slashReloadOut += s; },
      toggleAgentPane: () => false,
      setSessionId: () => {},
      setTheme: () => {},
      exit: () => {},
    });
    expect(slashReloadOut).toContain('plugins: 1 reloaded, 1 quarantined');

    // plugin run & invoke
    out = '';
    expect(await handlePluginSubcommand({
      subArgs: ['run', '/greet', 'world'],
      cwd: dataDir,
      dataDir,
      output: 'text',
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
      callDaemonRpc,
    })).toBe(0);
    expect(out).toContain('hello from plugin');
    expect(out).not.toContain('\x1b[');
    expect(calls.find((c) => c.method === 'plugins.invokeCommand')?.params).toEqual({
      name: 'greet',
      args: 'world',
      workspaceRoot: dataDir,
    });

    // plugin unload <id> and usage error without <id> or --all
    out = '';
    err = '';
    expect(await handlePluginSubcommand({
      subArgs: ['unload'],
      cwd: dataDir,
      dataDir,
      output: 'text',
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
      callDaemonRpc,
    })).toBe(2);
    expect(err).toContain('Usage: goodvibes plugin unload <id> | --all');

    out = '';
    err = '';
    expect(await handlePluginSubcommand({
      subArgs: ['unload', 'ok-plug'],
      cwd: dataDir,
      dataDir,
      output: 'text',
      out: (s) => { out += s; },
      errOut: (s) => { err += s; },
      callDaemonRpc,
    })).toBe(0);
    expect(out).toContain('Unloaded plugin(s): ok-plug (0 active VM(s) remaining).');

    // Interactive unknown /greet dispatches to plugins.invokeCommand when listed by plugins.list
    const invokedSlash: Array<{ method: string; params: Record<string, unknown> }> = [];
    let interactiveOut = '';
    let interactiveErr = '';
    const stubClient = createStubClient(async (method, params) => {
      invokedSlash.push({ method, params });
      if (method === 'plugins.list') {
        return { commands: [{ pluginId: 'ok-plug', name: 'greet', description: 'Greet user' }] };
      }
      if (method === 'plugins.invokeCommand') {
        return { ok: true, pluginId: 'ok-plug', command: 'greet', output: ['Hi there!'], result: null };
      }
      return {};
    });
    const matched = await tryInvokePluginSlashCommand({
      client: stubClient,
      cmdName: 'greet',
      args: 'everyone',
      sessionId: 'sess_7',
      cwd: dataDir,
      out: (s) => { interactiveOut += s; },
      errOut: (s) => { interactiveErr += s; },
    });
    expect(matched).toBe(true);
    expect(interactiveOut).toBe('Hi there!\n');
    expect(interactiveErr).toBe('');
    expect(invokedSlash[1]).toEqual({
      method: 'plugins.invokeCommand',
      params: { name: 'greet', args: 'everyone', sessionId: 'sess_7', workspaceRoot: dataDir },
    });

    // Unregistered command returns false cleanly
    const unmatched = await tryInvokePluginSlashCommand({
      client: stubClient,
      cmdName: 'nonexistent',
      args: '',
      sessionId: 'sess_7',
      cwd: dataDir,
      out: () => {},
      errOut: () => {},
    });
    expect(unmatched).toBe(false);
  });
});
