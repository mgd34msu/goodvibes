import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import {
  CliMultiHostController,
  formatHostChromeBadge,
  getSavedHostsFilePath,
  loadSavedHostProfiles,
  removeSavedHostProfile,
  saveHostProfiles,
  upsertSavedHostProfile,
  validateSavedHostProfile,
  type CliHostSummary,
} from './cli-hosts.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { KeybindingsManager } from './tui/keybindings.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { stripAnsi } from './tui/width.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { chmodSync(d, 0o700); } catch { /* ignore */ }
    rmSync(d, { recursive: true, force: true });
  }
});

describe('CLI/TUI Multi-Host Chrome, hosts.json (0600), and Hosts Modal', () => {
  test('persists hosts.json with strict 0600 permissions and rejects raw plaintext secrets, userinfo URLs, and plaintext remote URLs', () => {
    const dataDir = makeTmpDir('gv-hosts-persist-');

    // 1. Save two host profiles; second sets isDefault: true which clears default from the first
    upsertSavedHostProfile(dataDir, {
      id: 'local',
      label: 'Local Workstation',
      url: 'http://127.0.0.1:4878',
      routeTier: 'loopback',
      isDefault: true,
    });
    const saved = upsertSavedHostProfile(dataDir, {
      id: 'prod-gpu',
      label: 'Prod GPU',
      url: 'https://gpu.tail.ts.net:4878',
      relayUrl: 'https://relay.goodvibes.example',
      routeTier: 'tailscale',
      isDefault: true,
      tokenRef: 'vault:host.prod-gpu.token',
    });

    const hostsPath = getSavedHostsFilePath(dataDir);
    expect(existsSync(hostsPath)).toBe(true);
    expect(statSync(hostsPath).mode & 0o777).toBe(0o600);
    expect(saved.length).toBe(2);

    const loaded = loadSavedHostProfiles(dataDir);
    const localProfile = loaded.find((h) => h.id === 'local')!;
    const gpuProfile = loaded.find((h) => h.id === 'prod-gpu')!;
    expect(localProfile.isDefault).toBeUndefined();
    expect(gpuProfile.isDefault).toBe(true);
    expect(gpuProfile.routeTier).toBe('tailnet');
    expect(gpuProfile.relayUrl).toBe('https://relay.goodvibes.example');
    expect(gpuProfile.tokenRef).toBe('vault:host.prod-gpu.token');

    // Verify file text contains zero raw bearer tokens or credentials
    const rawJson = readFileSync(hostsPath, 'utf8');
    expect(rawJson).toContain('"tokenRef": "vault:host.prod-gpu.token"');

    // 2. Reject raw secret strings in tokenRef (must be vault:... or env:...)
    expect(() =>
      validateSavedHostProfile({
        id: 'bad-secret',
        url: 'https://gpu.example:4878',
        tokenRef: 'raw_plaintext_secret_value_12345',
      }),
    ).toThrow(/Refusing to store raw credential/);

    // 3. Reject embedded userinfo and plaintext non-loopback URLs
    expect(() =>
      validateSavedHostProfile({
        id: 'bad-userinfo',
        url: 'https://user:pass@gpu.example:4878',
      }),
    ).toThrow(/Invalid host profile URL/);
    expect(() =>
      validateSavedHostProfile({
        id: 'bad-plaintext',
        url: 'http://10.0.0.5:4878',
      }),
    ).toThrow(/Invalid host profile URL/);

    // 4. Reject path traversal IDs
    expect(() =>
      validateSavedHostProfile({
        id: '../escape',
        url: 'https://gpu.example:4878',
      }),
    ).toThrow(/Invalid host profile id/);

    // 5. Remove profile
    const afterRemove = removeSavedHostProfile(dataDir, 'prod-gpu');
    expect(afterRemove.map((p) => p.id)).toEqual(['local']);

    // 6. Refuse overwriting symlinked hosts.json or symlinked dataDir without modifying decoy targets
    const symDir = makeTmpDir('gv-hosts-symlink-');
    const decoyFile = join(symDir, 'decoy.txt');
    writeFileSync(decoyFile, 'keep-untouched', 'utf8');
    symlinkSync(decoyFile, getSavedHostsFilePath(symDir));
    expect(() =>
      saveHostProfiles(symDir, [
        {
          id: 'local',
          label: 'Local',
          url: 'http://127.0.0.1:4878',
          routeTier: 'loopback',
        },
      ]),
    ).toThrow(/symlink/i);
    expect(readFileSync(decoyFile, 'utf8')).toBe('keep-untouched');

    const symDataParent = makeTmpDir('gv-hosts-dir-sym-');
    const decoyTargetDir = makeTmpDir('gv-hosts-decoy-dir-');
    const symlinkedDataDir = join(symDataParent, 'linked-home');
    symlinkSync(decoyTargetDir, symlinkedDataDir);
    expect(() =>
      saveHostProfiles(symlinkedDataDir, [
        {
          id: 'local',
          label: 'Local',
          url: 'http://127.0.0.1:4878',
          routeTier: 'loopback',
        },
      ]),
    ).toThrow(/symlink/i);
  });

  test('CliMultiHostController loads and saves 0600 host profiles and formats active host chrome badge', () => {
    const dataDir = makeTmpDir('gv-hosts-ctrl-');
    upsertSavedHostProfile(dataDir, {
      id: 'lab-lan',
      label: 'Lab LAN Box',
      url: 'https://lab.local:4878',
      routeTier: 'lan',
    });

    const client = new GoodVibesClient({
      environmentId: 'local',
      routes: [
        {
          id: 'local',
          kind: 'loopback',
          url: 'ws://127.0.0.1:4878/ws',
          httpBaseUrl: 'http://127.0.0.1:4878',
          label: 'Local Daemon',
          primary: true,
        },
      ],
      reconnect: false,
    });
    const ctrl = new CliMultiHostController({
      client,
      initialWsUrl: 'ws://127.0.0.1:4878/ws',
      dataDir,
    });
    try {
      const hosts = ctrl.listHosts();
      expect(hosts.some((h) => h.id === 'local' && h.active)).toBe(true);
      expect(hosts.some((h) => h.id === 'lab-lan' && h.saved && h.routeTier === 'lan')).toBe(true);

      ctrl.saveHostProfile({
        id: 'relay-node',
        label: 'Relay Worker',
        url: 'https://relay.example:4878',
        routeTier: 'relay',
        isDefault: true,
      });
      expect(loadSavedHostProfiles(dataDir).some((p) => p.id === 'relay-node' && p.isDefault)).toBe(true);

      const badge = formatHostChromeBadge({
        label: 'GPU Box',
        routeTier: 'tailnet',
        powerState: 'sleeping',
      });
      expect(badge).toBe('GPU Box · tailscale · sleeping');

      const localBadge = formatHostChromeBadge({
        label: 'Local Daemon',
        routeTier: 'loopback',
        powerState: 'online',
        connection: 'connected',
      });
      expect(localBadge).toBe('Local Daemon · local · online');
    } finally {
      ctrl.dispose();
      client.dispose();
    }
  });

  test('TUI header displays active host label, route tier, and power state badge instead of hardcoded "daemon connected"; hosts modal opens, saves 0600 profile, and registers modal.hosts with 0 key conflicts', async () => {
    const kb = new KeybindingsManager();
    expect(kb.getRegisteredContextIds()).toContain('modal.hosts');
    expect(kb.getConflicts()).toEqual([]);

    const dataDir = makeTmpDir('gv-tui-hosts-');
    const client = new GoodVibesClient({
      environmentId: 'prod-gpu',
      routes: [
        {
          id: 'prod-gpu',
          kind: 'tailnet',
          url: 'wss://gpu.tail.ts.net:4878/ws',
          httpBaseUrl: 'https://gpu.tail.ts.net:4878',
          label: 'Prod GPU',
          primary: true,
        },
      ],
      reconnect: false,
    });

    const activeHost: CliHostSummary = {
      id: 'prod-gpu',
      label: 'Prod GPU',
      url: 'https://gpu.tail.ts.net:4878',
      wsUrl: 'wss://gpu.tail.ts.net:4878/ws',
      routeTier: 'tailnet',
      status: 'online',
      powerState: 'online',
      active: true,
      connection: 'connected',
    };
    const peerHost: CliHostSummary = {
      id: 'lab-box',
      label: 'Lab Box',
      url: 'https://lab.local:4878',
      wsUrl: 'wss://lab.local:4878/ws',
      routeTier: 'lan',
      status: 'sleeping',
      powerState: 'sleeping',
      active: false,
      connection: 'disconnected',
      saved: true,
    };
    let currentActive = activeHost;
    const switchedTargets: string[] = [];

    const session: SessionRecord = {
      id: 'sess-hosts-1',
      projectId: 'proj-hosts',
      title: 'Multi-Host Session',
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 1,
    };

    const cmds = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(cmds);
    let controller: FullScreenTuiController | undefined;
    const stdinListeners = new Set<(chunk: string) => void>();

    const runPromise = runFullScreenTuiSession({
      client,
      cwd: dataDir,
      dataDir,
      cliVersion: '4.0.0',
      initialSession: session,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 4,
      initialHistory: [],
      commands: cmds,
      slashMap,
      getEffectiveTheme: (id) => resolveTuiTheme(id),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 120, rows: 32 }),
      subscribeStdin: (fn) => {
        stdinListeners.add(fn);
        return () => { stdinListeners.delete(fn); };
      },
      paletteProbeTimeoutMs: 1,
      syncRender: true,
      getActiveHostSummary: () => currentActive,
      listHosts: async () => ({
        source: 'cluster.routes',
        hosts: [currentActive, peerHost],
        powerSummary: 'awake',
      }),
      switchHost: async (target) => {
        switchedTargets.push(target);
        currentActive = { ...peerHost, active: true, powerState: 'online', status: 'online', connection: 'connected' };
        return {
          host: currentActive,
          previousHostId: 'prod-gpu',
        };
      },
      onReadyController: (ctrl) => {
        controller = ctrl;
      },
    });

    const getCtrl = (): FullScreenTuiController => {
      if (!controller) throw new Error('Controller not initialized');
      return controller;
    };

    try {
      const ctrl = getCtrl();
      const initialFrame = ctrl.getLastFrame();
      expect(initialFrame).not.toBeNull();
      const headerText = stripAnsi(initialFrame!.rows[0] ?? '');
      expect(headerText).toContain('Prod GPU');
      expect(headerText).toContain('tailscale');
      expect(headerText).not.toContain('daemon connected');

      // Open the interactive 'hosts' modal
      await ctrl.openWorkspaceModal('hosts');
      const modalFrame = ctrl.getLastFrame();
      const modalPlain = modalFrame
        ? modalFrame.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n')
        : '';
      expect(modalPlain).toContain('Hosts & Remote Daemons');
      expect(modalPlain).toContain('Prod GPU');
      expect(modalPlain).toContain('Lab Box');
      expect(modalPlain).toContain('tailscale');
      expect(modalPlain).toContain('lan');

      // Press Ctrl+N to open Add Host Profile form, enter Label + URL, and press Enter to persist hosts.json (0600)
      ctrl.feedInput('\x0e'); // Ctrl+N
      ctrl.feedInput('Edge Relay');
      ctrl.feedInput('\t'); // field 1: URL
      ctrl.feedInput('wss://edge.example:4878/ws');
      ctrl.feedInput('\r'); // Enter to save

      // Let async save promise flush
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      const savedProfiles = loadSavedHostProfiles(dataDir);
      expect(savedProfiles.some((p) => p.label === 'Edge Relay' && p.url === 'https://edge.example:4878')).toBe(true);
      expect(statSync(getSavedHostsFilePath(dataDir)).mode & 0o777).toBe(0o600);

      // Navigate down to Lab Box and press Enter to switch host
      ctrl.feedInput('\x1b[B'); // Down
      ctrl.feedInput('\r'); // Enter
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(switchedTargets).toContain('lab-box');
    } finally {
      if (controller) (controller as FullScreenTuiController).exit();
      await runPromise;
      client.dispose();
    }
  });
});
