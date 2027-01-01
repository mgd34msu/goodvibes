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
  resolveDetachedDaemonCommand,
} from './cli-daemon-bootstrap.ts';
import { handleDaemonManagementCommand } from './cli-management-commands.ts';
import { handleMcpSubcommand } from './cli-mcp-commands.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import {
  generateServiceConfig,
  handleServiceSubcommand,
  resolvePreferredServiceBinary,
} from './subcommands.ts';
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

  test('handleDaemonOrWebCommand serves packaged web-dist, warns when missing, exits 75 when supervised, and self-relaunches when unsupervised', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-web-dist-'));
    const webDist = join(dir, 'web-dist');
    mkdirSync(webDist, { recursive: true });
    writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body>Packaged WebUI</body></html>', 'utf8');

    try {
      // 1. Serves web-dist/index.html and announces WebUI availability, then exits 75 on supervised auto-update restart handover
      let webOut = '';
      let servedHtml = '';
      let servedStatus = 0;
      let capturedAutoUpdate: DaemonOptions['autoUpdate'];
      let relaunchCalls = 0;
      const webDataDir = join(dir, 'data-with-ui');
      const codeWithUi = await handleDaemonOrWebCommand({
        parsed: parseCliArgs(['web', '--port', '0', '--standalone']),
        cwd: dir,
        dataDir: webDataDir,
        standaloneDaemonOptions: { dataDir: webDataDir, dbPath: ':memory:' },
        webDistDirResolver: () => webDist,
        isSupervisedImpl: () => true,
        relaunchDaemonImpl: () => {
          relaunchCalls += 1;
          return { ok: true, pid: 12345 };
        },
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
      expect(webOut).toContain('The web app: ');
      expect(codeWithUi).toBe(75);
      expect(relaunchCalls).toBe(0);

      // 2. When web-dist is absent and daemon is unsupervised, warns and self-relaunches cleanly (exit 0) instead of exiting dead with 75
      let noUiOut = '';
      let capturedNoUiAutoUpdate: DaemonOptions['autoUpdate'];
      const noUiDataDir = join(dir, 'data-no-ui');
      const codeNoUi = await handleDaemonOrWebCommand({
        parsed: parseCliArgs(['web', '--port', '0', '--standalone']),
        cwd: dir,
        dataDir: noUiDataDir,
        standaloneDaemonOptions: { dataDir: noUiDataDir, dbPath: ':memory:' },
        webDistDirResolver: () => undefined,
        isSupervisedImpl: () => false,
        relaunchDaemonImpl: () => {
          relaunchCalls += 1;
          return { ok: true, pid: 12345 };
        },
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
      expect(noUiOut).not.toContain('The web app: ');
      expect(noUiOut).toContain('Warning: the files of the web app are not there');
      expect(codeNoUi).toBe(0);
      expect(relaunchCalls).toBe(1);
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
    expect(out1).toContain('Signed in to "linear".');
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
        cliVersion: '4.4.0-test',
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

  test('R423-W2 #1: resolveDetachedDaemonCommand and detached bootstrap keep shared daemon alive across first CLI exit', async () => {
    // Precedence: sibling goodvibes-daemon -> compiled goodvibes daemon -> repo daemon entry -> PATH fallback
    const existing = new Set<string>([
      '/opt/gv/goodvibes-daemon',
      '/repo/apps/daemon/src/index.ts',
    ]);
    expect(
      resolveDetachedDaemonCommand({
        execPath: '/opt/gv/goodvibes',
        moduleDir: '/repo/apps/cli/src',
        env: {},
        exists: (p) => existing.has(p),
        realpath: (p) => p,
        which: () => null,
      }),
    ).toEqual(['/opt/gv/goodvibes-daemon']);

    existing.delete('/opt/gv/goodvibes-daemon');
    expect(
      resolveDetachedDaemonCommand({
        execPath: '/opt/gv/goodvibes',
        moduleDir: '/repo/apps/cli/src',
        env: { GOODVIBES_PORT: '5123' },
        exists: (p) => existing.has(p),
        realpath: (p) => p,
        which: () => null,
      }),
    ).toEqual(['/opt/gv/goodvibes', 'daemon', '--port', '5123']);

    expect(
      resolveDetachedDaemonCommand({
        execPath: '/usr/bin/bun',
        moduleDir: '/repo/apps/cli/src',
        env: {},
        exists: (p) => existing.has(p),
        realpath: (p) => p,
        which: () => null,
      }),
    ).toEqual(['/usr/bin/bun', '--config=/dev/null', '--no-env-file', '--tsconfig-override=/dev', '/repo/apps/daemon/src/index.ts']);

    // When detached spawn publishes daemon.json, CLI A gets embeddedDaemon=null so exiting CLI A
    // never stops the shared daemon that CLI B attached to.
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-detached-shared-'));
    let detachedDaemon: RunningDaemon | null = null;
    try {
      const spawnedCmds: Array<readonly string[]> = [];
      let spawnedHome: string | undefined;
      const connA = await bootstrapDaemonConnection({
        standalone: false,
        dataDir: dir,
        detachedDaemonCommand: ['/opt/gv/goodvibes-daemon'],
        spawnDetachedDaemonImpl: async (cmd, env) => {
          spawnedCmds.push(cmd);
          spawnedHome = env['GOODVIBES_HOME'];
          detachedDaemon = await startDaemon({
            port: 0,
            dataDir: dir,
            writeDiscoveryFile: true,
          });
          return {};
        },
      });
      expect(spawnedCmds).toEqual([['/opt/gv/goodvibes-daemon']]);
      expect(spawnedHome).toBe(dir);
      expect(connA.embeddedDaemon).toBeNull();
      expect(connA.wsUrl).toBe(detachedDaemon!.wsUrl);

      // Second CLI attaches to the same detached daemon
      const connB = await bootstrapDaemonConnection({
        standalone: false,
        dataDir: dir,
      });
      expect(connB.embeddedDaemon).toBeNull();
      expect(connB.wsUrl).toBe(connA.wsUrl);
      expect(connB.token).toBe(connA.token);

      // CLI A exits (`if (connA.embeddedDaemon) await connA.embeddedDaemon.stop()`) -> daemon stays healthy for CLI B!
      if (connA.embeddedDaemon) await connA.embeddedDaemon.stop();
      const healthResp = await fetch(`${detachedDaemon!.url}/health`);
      expect(healthResp.status).toBe(200);
    } finally {
      await (detachedDaemon as RunningDaemon | null)?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('R423-W2 #4: systemd service install runs daemon-reload and enables goodvibes-daemon.service', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-systemd-enable-'));
    try {
      const unitPath = join(dir, 'goodvibes-daemon.service');
      const invoked: Array<readonly string[]> = [];
      let stdout = '';
      let stderr = '';
      const rc = await handleServiceSubcommand(
        ['install', 'systemd'],
        dir,
        (s) => { stdout += s; },
        (s) => { stderr += s; },
        {
          unitPathOverride: unitPath,
          resolveBinaryImpl: () => '/usr/local/bin/goodvibes-daemon',
          whichImpl: (cmd) => (cmd === 'systemctl' ? '/usr/bin/systemctl' : null),
          runContainedImpl: async (cmd) => {
            invoked.push(cmd);
            return {
              exitCode: 0,
              stdout: '',
              stderr: '',
              timedOut: false,
              aborted: false,
              truncated: false,
              sandboxedWithBwrap: false,
              durationMs: 1,
            };
          },
        },
      );
      expect(rc).toBe(0);
      expect(existsSync(unitPath)).toBe(true);
      expect(invoked).toEqual([
        ['systemctl', '--user', 'daemon-reload'],
        ['systemctl', '--user', 'enable', 'goodvibes-daemon.service'],
      ]);
      expect(stdout).toContain('The service is installed with systemd and starts by itself');
      expect(stderr).toBe('');

      // If `systemctl --user enable` fails (e.g. headless container without user bus), emit warning and still return 0
      let warnErr = '';
      const rcWarn = await handleServiceSubcommand(
        ['install', 'systemd'],
        dir,
        () => {},
        (s) => { warnErr += s; },
        {
          unitPathOverride: unitPath,
          resolveBinaryImpl: () => '/usr/local/bin/goodvibes-daemon',
          whichImpl: (cmd) => (cmd === 'systemctl' ? '/usr/bin/systemctl' : null),
          runContainedImpl: async (cmd) => ({
            exitCode: cmd.includes('enable') ? 1 : 0,
            stdout: '',
            stderr: cmd.includes('enable') ? 'Failed to connect to bus' : '',
            timedOut: false,
            aborted: false,
            truncated: false,
            sandboxedWithBwrap: false,
            durationMs: 1,
          }),
        },
      );
      expect(rcWarn).toBe(0);
      expect(warnErr).toContain('systemctl --user enable goodvibes-daemon.service');
      expect(warnErr).toContain('Failed to connect to bus');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('R423-W2 #5: goodvibes pair shows an address other devices can open, and says when only this computer can', async () => {
    const makePairClient = (addresses: readonly string[] = []) => new StubRpcClient(createInitialClientState(), async (method, params) => {
      if (method === 'daemon.addresses') return { addresses };
      if (method === 'remote.pairingQr') {
        const base = typeof params['baseUrl'] === 'string' ? params['baseUrl'] : 'http://127.0.0.1:4878';
        return {
          code: 'PAIR-1234',
          url: `${base}/#pair=PAIR-1234`,
          ascii: '####',
          expiresAt: Date.now() + 300_000,
        };
      }
      return { ok: true };
    });

    // 1. No other device can open it: said once, beside the code
    let loopOut = '';
    let loopErr = '';
    const resLoop = await handleDaemonManagementCommand({
      parsed: parseCliArgs(['pair']),
      cwd: tmpdir(),
      wsUrl: 'ws://127.0.0.1:4878/ws',
      client: makePairClient(),
      snapshot: { projects: [], sessions: [], approvals: [], fleet: [], previews: [], drivers: [], defaultDriver: 'native', providerDrivers: {}, cursor: 0, permissionMode: 'jev-decides', autonomyLevel: 'medium' },
      out: (s) => { loopOut += s; },
      errOut: (s) => { loopErr += s; },
    });
    expect(resLoop).toEqual({ kind: 'handled', exitCode: 0 });
    expect(loopOut).toContain('Address: http://127.0.0.1:4878/#pair=PAIR-1234\n\n');
    expect(loopErr.match(/Only this computer can open this address/g)).toHaveLength(1);

    // 2. The same in JSON, as `warning`
    let jsonOut = '';
    const resJson = await handleDaemonManagementCommand({
      parsed: parseCliArgs(['pair', '--json']),
      cwd: tmpdir(),
      wsUrl: 'ws://localhost:4878/ws',
      client: makePairClient(),
      snapshot: { projects: [], sessions: [], approvals: [], fleet: [], previews: [], drivers: [], defaultDriver: 'native', providerDrivers: {}, cursor: 0, permissionMode: 'jev-decides', autonomyLevel: 'medium' },
      out: (s) => { jsonOut += s; },
      errOut: () => {},
    });
    expect(resJson).toEqual({ kind: 'handled', exitCode: 0 });
    const parsedJson = JSON.parse(jsonOut) as { readonly warning?: string };
    expect(parsedJson.warning).toContain('Only this computer can open this address');

    // 3. The best address the service knows for other devices comes first, unless --origin names one
    for (const [subArgs, shown] of [
      [[], 'Address: https://my-box.tailnet.ts.net/#pair=PAIR-1234\nOr: http://192.168.1.5:4878/#pair=PAIR-1234\nOn this computer: http://127.0.0.1:4878/#pair=PAIR-1234\n\n'],
      [['--origin', 'https://gv.example.com'], 'Address: https://gv.example.com/#pair=PAIR-1234\n\n'],
    ] as const) {
      let remoteOut = '';
      let remoteErr = '';
      const resRemote = await handleDaemonManagementCommand({
        parsed: { ...parseCliArgs(['pair']), subArgs },
        cwd: tmpdir(),
        wsUrl: 'ws://127.0.0.1:4878/ws',
        client: makePairClient(['https://my-box.tailnet.ts.net', 'http://192.168.1.5:4878']),
        snapshot: { projects: [], sessions: [], approvals: [], fleet: [], previews: [], drivers: [], defaultDriver: 'native', providerDrivers: {}, cursor: 0, permissionMode: 'jev-decides', autonomyLevel: 'medium' },
        out: (s) => { remoteOut += s; },
        errOut: (s) => { remoteErr += s; },
      });
      expect(resRemote).toEqual({ kind: 'handled', exitCode: 0 });
      expect(remoteOut).toContain(shown);
      expect(remoteErr).toBe('');
    }
  });

  test('R423-W2 #6 (CLI): goodvibes mcp oauth forwards --allow-http and --allow-private-host to mcp.oauthStart and mcp.oauthComplete', async () => {
    const client = new StubRpcClient(createInitialClientState(), async (method) => {
      if (method === 'mcp.oauthStart') {
        return {
          state: 'st-local-1',
          authorizationUrl: 'http://127.0.0.1:9100/authorize',
          issuer: 'http://127.0.0.1:9100',
        };
      }
      return { ok: true, serverId: 'local-mcp', issuer: 'http://127.0.0.1:9100' };
    });

    let startOut = '';
    const rcStart = await handleMcpSubcommand({
      parsed: {
        ...parseCliArgs(['mcp']),
        subArgs: ['oauth', 'local-mcp', 'http://127.0.0.1:9100/mcp', '--allow-http', '--allow-private-host'],
      },
      cwd: process.cwd(),
      dataDir: tmpdir(),
      wsUrl: 'ws://127.0.0.1:4878/ws',
      client,
      out: (s) => { startOut += s; },
      errOut: () => {},
    });
    expect(rcStart).toBe(0);
    expect(client.calls[0]).toEqual({
      method: 'mcp.oauthStart',
      params: {
        id: 'local-mcp',
        serverUrl: 'http://127.0.0.1:9100/mcp',
        redirectUri: 'http://127.0.0.1:1/api/mcp/oauth/callback',
        allowHttp: true,
        allowPrivateHost: true,
      },
    });
    expect(startOut).toContain('--allow-http');
    expect(startOut).toContain('--allow-private-host');

    const rcComplete = await handleMcpSubcommand({
      parsed: {
        ...parseCliArgs(['mcp']),
        subArgs: ['oauth', 'complete', 'st-local-1', 'code-1', '--allow-http', '--allow-private-host'],
      },
      cwd: process.cwd(),
      dataDir: tmpdir(),
      client,
      out: () => {},
      errOut: () => {},
    });
    expect(rcComplete).toBe(0);
    expect(client.calls[1]).toEqual({
      method: 'mcp.oauthComplete',
      params: {
        state: 'st-local-1',
        code: 'code-1',
        allowHttp: true,
        allowPrivateHost: true,
      },
    });
  });
});
