import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInitialClientState,
  GoodVibesClient,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { startDaemon, type DaemonOptions, type RunningDaemon } from '@goodvibes/daemon';
import { HomeLockBusyError } from '@goodvibes/kernel';
import { parseCliArgs } from './cli-args.ts';
import {
  bootstrapDaemonConnection,
  handleDaemonOrWebCommand,
  resolveCliWebDistDir,
} from './cli-daemon-bootstrap.ts';
import { handleMcpSubcommand } from './cli-mcp-commands.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { generateServiceConfig, resolvePreferredServiceBinary } from './subcommands.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';

class StubRpcClient extends GoodVibesClient {
  readonly calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
  private readonly stubState: ClientRuntimeState;
  private readonly responder: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;

  constructor(
    state: ClientRuntimeState,
    responder: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown,
  ) {
    super({ wsUrl: 'ws://127.0.0.1:1/ws', reconnect: false });
    this.stubState = state;
    this.responder = responder;
  }

  override getState(): ClientRuntimeState {
    return this.stubState;
  }

  override subscribeState(_listener: (st: ClientRuntimeState) => void): () => void {
    return () => {};
  }

  override subscribeEvents(): () => void {
    return () => {};
  }

  override async call<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
    const rec = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
    this.calls.push({ method, params: rec });
    return (await this.responder(method, rec)) as TResult;
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

describe('Workstream 2 CLI, service, embedded daemon, MCP OAuth, and TUI channel toggle', () => {
  test('resolveCliWebDistDir checks env, execPath, symlink realpath, and repo fallback while requiring index.html', () => {
    const existing = new Set<string>([
      '/env/web/index.html',
      '/bin/web-dist/index.html',
      '/parent/web-dist/index.html',
      '/runtime/web-dist/index.html',
      '/repo/apps/web/dist/index.html',
    ]);
    const exists = (p: string): boolean => existing.has(p);

    expect(
      resolveCliWebDistDir({
        env: { GOODVIBES_WEB_DIST_DIR: '/env/web' },
        execPath: '/bin/goodvibes',
        moduleDir: '/repo/apps/cli/src',
        exists,
        realpath: (p) => p,
      }),
    ).toBe('/env/web');

    existing.delete('/env/web/index.html');
    expect(
      resolveCliWebDistDir({
        env: { GOODVIBES_WEB_DIST_DIR: '/env/web' },
        execPath: '/bin/goodvibes',
        moduleDir: '/repo/apps/cli/src',
        exists,
        realpath: (p) => p,
      }),
    ).toBe('/bin/web-dist');

    existing.delete('/bin/web-dist/index.html');
    existing.delete('/parent/web-dist/index.html');
    expect(
      resolveCliWebDistDir({
        env: {},
        execPath: '/home/u/.local/bin/goodvibes',
        moduleDir: '/repo/apps/cli/src',
        exists,
        realpath: () => '/runtime/goodvibes',
      }),
    ).toBe('/runtime/web-dist');

    existing.delete('/runtime/web-dist/index.html');
    expect(
      resolveCliWebDistDir({
        env: {},
        execPath: '/home/u/.local/bin/goodvibes',
        moduleDir: '/repo/apps/cli/src',
        exists,
        realpath: (p) => p,
      }),
    ).toBe('/repo/apps/web/dist');

    existing.clear();
    expect(
      resolveCliWebDistDir({
        env: {},
        execPath: '/home/u/.local/bin/goodvibes',
        moduleDir: '/repo/apps/cli/src',
        exists,
        realpath: (p) => p,
      }),
    ).toBeUndefined();
  });

  test('handleDaemonOrWebCommand serves packaged web-dist, warns when missing, and returns EX_TEMPFAIL (75) on auto-update restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-web-dist-'));
    const webDist = join(dir, 'web-dist');
    mkdirSync(webDist, { recursive: true });
    writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body>Packaged WebUI</body></html>', 'utf8');

    try {
      // 1. Serves web-dist/index.html and announces WebUI availability, then exits 75 on auto-update restart handover
      let webOut = '';
      let servedHtml = '';
      let servedStatus = 0;
      let capturedAutoUpdate: DaemonOptions['autoUpdate'];
      const webDataDir = join(dir, 'data-with-ui');
      const codeWithUi = await handleDaemonOrWebCommand({
        parsed: parseCliArgs(['web', '--port', '0', '--standalone']),
        cwd: dir,
        dataDir: webDataDir,
        standaloneDaemonOptions: { dataDir: webDataDir, dbPath: ':memory:' },
        webDistDirResolver: () => webDist,
        startDaemonImpl: (opts) => {
          capturedAutoUpdate = opts?.autoUpdate;
          return startDaemon(opts);
        },
        out: (s) => { webOut += s; },
        onStarted: (running) => {
          void (async () => {
            const resp = await fetch(`${running.url}/`);
            servedStatus = resp.status;
            servedHtml = await resp.text();
            await running.stop();
            await capturedAutoUpdate?.requestRestart?.();
          })();
        },
      });
      expect(typeof capturedAutoUpdate?.requestRestart).toBe('function');
      expect(typeof capturedAutoUpdate?.onIncompleteHandover).toBe('function');
      expect(servedStatus).toBe(200);
      expect(servedHtml).toContain('Packaged WebUI');
      expect(webOut).toContain('WebUI available at ');
      expect(codeWithUi).toBe(75);

      // 2. When web-dist is absent, `goodvibes web` prints an actionable warning instead of claiming WebUI is available
      let noUiOut = '';
      let capturedNoUiAutoUpdate: DaemonOptions['autoUpdate'];
      const noUiDataDir = join(dir, 'data-no-ui');
      const codeNoUi = await handleDaemonOrWebCommand({
        parsed: parseCliArgs(['web', '--port', '0', '--standalone']),
        cwd: dir,
        dataDir: noUiDataDir,
        standaloneDaemonOptions: { dataDir: noUiDataDir, dbPath: ':memory:' },
        webDistDirResolver: () => undefined,
        startDaemonImpl: (opts) => {
          capturedNoUiAutoUpdate = opts?.autoUpdate;
          return startDaemon(opts);
        },
        out: (s) => { noUiOut += s; },
        onStarted: (running) => {
          void (async () => {
            await running.stop();
            await capturedNoUiAutoUpdate?.requestRestart?.();
          })();
        },
      });
      expect(noUiOut).not.toContain('WebUI available at ');
      expect(noUiOut).toContain('Warning: WebUI bundle (web-dist/index.html) not found');
      expect(codeNoUi).toBe(75);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolvePreferredServiceBinary and generateServiceConfig prefer sibling goodvibes-daemon when installed', () => {
    const withSibling = resolvePreferredServiceBinary({
      which: (cmd) => (cmd === 'goodvibes' ? '/usr/local/bin/goodvibes' : null),
      isFile: (p) => p === '/usr/local/bin/goodvibes-daemon',
    });
    expect(withSibling).toBe('/usr/local/bin/goodvibes-daemon');

    const withoutSibling = resolvePreferredServiceBinary({
      which: (cmd) => (cmd === 'goodvibes' ? '/usr/local/bin/goodvibes' : null),
      isFile: () => false,
    });
    expect(withoutSibling).toBe('/usr/local/bin/goodvibes');

    const systemdDedicated = generateServiceConfig('systemd', '/usr/local/bin/goodvibes-daemon');
    expect(systemdDedicated).toContain('ExecStart=/usr/local/bin/goodvibes-daemon\n');
    expect(systemdDedicated).not.toContain('goodvibes-daemon daemon');

    const launchdDedicated = generateServiceConfig('launchd', '/usr/local/bin/goodvibes-daemon');
    expect(launchdDedicated).toContain('<string>/usr/local/bin/goodvibes-daemon</string>');
    expect(launchdDedicated).not.toContain('<string>daemon</string>');

    const systemdUnified = generateServiceConfig('systemd', '/usr/local/bin/goodvibes');
    expect(systemdUnified).toContain('ExecStart=/usr/local/bin/goodvibes daemon\n');
  });

  test('second CLI attaches cleanly to first CLI embedded daemon via discovery file and HomeLockBusyError recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-shared-embed-'));
    let conn1: Awaited<ReturnType<typeof bootstrapDaemonConnection>> | null = null;
    let conn2: Awaited<ReturnType<typeof bootstrapDaemonConnection>> | null = null;
    try {
      // First non-standalone CLI starts an embedded daemon and writes daemon.json
      conn1 = await bootstrapDaemonConnection({
        standalone: false,
        dataDir: dir,
      });
      expect(conn1.embeddedDaemon).not.toBeNull();
      expect(existsSync(join(dir, 'daemon.json'))).toBe(true);

      // Second CLI on the same dataDir attaches to the first embedded daemon instead of hitting HomeLockBusyError
      conn2 = await bootstrapDaemonConnection({
        standalone: false,
        dataDir: dir,
      });
      expect(conn2.embeddedDaemon).toBeNull();
      expect(conn2.wsUrl).toBe(conn1.wsUrl);
      expect(conn2.token).toBe(conn1.token);

      await conn1.embeddedDaemon?.stop();
      conn1 = null;
      conn2 = null;

      // Race recovery when daemon.json appears just as startDaemon throws HomeLockBusyError
      const lateDir = join(dir, 'late-race');
      mkdirSync(lateDir, { recursive: true });
      let lateHolder: RunningDaemon | null = null;
      try {
        const lateAttach = await bootstrapDaemonConnection({
          standalone: false,
          dataDir: lateDir,
          startDaemonImpl: async (opts) => {
            lateHolder = await startDaemon({ ...opts, writeDiscoveryFile: true });
            throw new HomeLockBusyError(lateDir, process.pid, Date.now());
          },
        });
        expect(lateAttach.embeddedDaemon).toBeNull();
        expect(lateAttach.wsUrl).toBe(lateHolder!.wsUrl);
        expect(lateAttach.token).toBe(lateHolder!.token);
      } finally {
        await (lateHolder as RunningDaemon | null)?.stop().catch(() => {});
      }
    } finally {
      await conn1?.embeddedDaemon?.stop().catch(() => {});
      await conn2?.embeddedDaemon?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('goodvibes mcp oauth complete supports positional, flag, and callback URL forms', async () => {
    const client = new StubRpcClient(createInitialClientState(), async () => ({
      ok: true,
      serverId: 'linear',
      issuer: 'https://auth.linear.example',
    }));

    // 1. Positional: <state> <code> <iss>
    let out1 = '';
    const rc1 = await handleMcpSubcommand({
      parsed: { ...parseCliArgs(['mcp']), subArgs: ['oauth', 'complete', 'st-pos-1', 'code-pos-1', 'https://auth.linear.example'] },
      cwd: process.cwd(),
      dataDir: tmpdir(),
      client,
      out: (s) => { out1 += s; },
      errOut: () => {},
    });
    expect(rc1).toBe(0);
    expect(out1).toContain('Completed MCP OAuth sign-in for "linear"');
    expect(client.calls[0]).toEqual({
      method: 'mcp.oauthComplete',
      params: { state: 'st-pos-1', code: 'code-pos-1', iss: 'https://auth.linear.example' },
    });

    // 2. Flag form: [server] --code ... --state ...
    const rc2 = await handleMcpSubcommand({
      parsed: { ...parseCliArgs(['mcp']), subArgs: ['oauth', 'complete', 'linear', '--code', 'code-flag-2', '--state', 'st-flag-2'] },
      cwd: process.cwd(),
      dataDir: tmpdir(),
      client,
      out: () => {},
      errOut: () => {},
    });
    expect(rc2).toBe(0);
    expect(client.calls[1]).toEqual({
      method: 'mcp.oauthComplete',
      params: { state: 'st-flag-2', code: 'code-flag-2' },
    });

    // 3. Full callback URL form
    const rc3 = await handleMcpSubcommand({
      parsed: {
        ...parseCliArgs(['mcp']),
        subArgs: ['oauth', 'complete', 'http://127.0.0.1:4878/api/mcp/oauth/callback?code=code-url-3&state=st-url-3'],
      },
      cwd: process.cwd(),
      dataDir: tmpdir(),
      client,
      out: () => {},
      errOut: () => {},
    });
    expect(rc3).toBe(0);
    expect(client.calls[2]).toEqual({
      method: 'mcp.oauthComplete',
      params: { state: 'st-url-3', code: 'code-url-3' },
    });
  });

  test('TUI Chat App Bridges toggle reads mod-channels from modules.list and invokes modules.setEnabled(mod-channels)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-tui-channels-'));
    try {
      const sess: SessionRecord = {
        id: 'sess-ch-1',
        projectId: 'proj-1',
        title: 'Channels Test',
        driverId: 'native',
        model: 'gpt-5',
        status: 'idle',
        activeTurnId: null,
        createdAt: 1,
        updatedAt: 1,
      };
      let channelsModuleEnabled = true;
      const baseState: ClientRuntimeState = {
        ...createInitialClientState(),
        connection: 'connected',
        sessions: [sess],
      };
      const client = new StubRpcClient(baseState, async (method, params) => {
        if (method === 'modules.list') {
          return {
            modules: [
              { id: 'mod-channels', enabled: channelsModuleEnabled, builtIn: false },
            ],
          };
        }
        if (method === 'modules.setEnabled' && params['moduleId'] === 'mod-channels') {
          channelsModuleEnabled = Boolean(params['enabled']);
          return { ok: true };
        }
        if (method === 'settings.get') {
          return { value: false };
        }
        return { ok: true };
      });

      let ctrl: FullScreenTuiController | undefined;
      let readyResolve!: () => void;
      const readyPromise = new Promise<void>((r) => { readyResolve = r; });
      const loopPromise = runFullScreenTuiSession({
        client,
        cwd: dataDir,
        dataDir,
        cliVersion: '4.2.2-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: true,
        quiet: false,
        verbose: false,
        toolCount: 10,
        initialHistory: [],
        commands: createBuiltinSlashCommands(),
        slashMap: buildSlashCommandMap(createBuiltinSlashCommands()),
        getEffectiveTheme: () => resolveTuiTheme('plain'),
        executeLine: async () => {},
        writeStdout: () => {},
        getSize: () => ({ cols: 110, rows: 32 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; readyResolve(); },
      });
      await readyPromise;

      // Open `/setup` wizard -> topic 2 (`chat-apps`): initial state must reflect mod-channels=true from modules.list
      await ctrl!.openWorkspaceModal('setup');
      ctrl!.feedInput('\x1b[C'); // topic 1 (sign-in)
      ctrl!.feedInput('\x1b[C'); // topic 2 (chat-apps)
      // Toggle checkbox with Space (true -> false) and save with Ctrl+S
      ctrl!.feedInput(' ');
      ctrl!.feedInput('\x13');
      await flushMicrotasks();

      expect(
        client.calls.some(
          (c) => c.method === 'modules.setEnabled' && c.params['moduleId'] === 'mod-channels' && c.params['enabled'] === false,
        ),
      ).toBe(true);
      expect(channelsModuleEnabled).toBe(false);

      // Re-open `/setup` -> topic 2 (`chat-apps`): toggle false -> true and save
      await ctrl!.openWorkspaceModal('setup');
      ctrl!.feedInput('\x1b[C');
      ctrl!.feedInput('\x1b[C');
      ctrl!.feedInput(' ');
      ctrl!.feedInput('\x13');
      await flushMicrotasks();

      expect(
        client.calls.some(
          (c) => c.method === 'modules.setEnabled' && c.params['moduleId'] === 'mod-channels' && c.params['enabled'] === true,
        ),
      ).toBe(true);
      expect(channelsModuleEnabled).toBe(true);

      ctrl!.exit();
      await loopPromise;
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
