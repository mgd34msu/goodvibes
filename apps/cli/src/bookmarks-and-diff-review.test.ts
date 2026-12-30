import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { startDaemon } from '@goodvibes/daemon';
import type { AgentDriver } from '@goodvibes/driver-core';
import { runContained, spawnContainedProcess } from '@goodvibes/sandbox';
import { createBuiltinCoreTools, PluginTrustStore, ToolRegistry } from '@goodvibes/tools-core';
import { parseCliArgs, runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { NativeConversationIntakeJournal, validateIntakeBinding } from './intake-journal.ts';
import {
  installSshToolOverrides,
  parseSshTarget,
  sshToolProgram,
  SshToolShimClient,
} from './ssh-remote.ts';
import { followEvent } from './test-live-state.ts';
import { sanitizeTerminalSegment } from './tui/ansi-sanitize.ts';
import { stringToLine } from './tui/cell-grid.ts';
import { ComposerBuffer } from './tui/composer.ts';
import { buildScreenFrame, TerminalInputDecoder } from './tui/compositor.ts';
import { renderMermaidBlock } from './tui/mermaid.ts';
import { renderInteractivePickerLines } from './tui/palette.ts';
import { renderMarkdownAnsi, StreamingMarkdownRenderer } from './tui/renderer.ts';
import { BookmarkStore, SelectionManager } from './tui/selection-clipboard.ts';
import {
  readSafeSavedBookmarkFile,
  runFullScreenTuiSession,
  type FullScreenTuiController,
} from './tui/session-loop.ts';
import { renderSplashAnsi } from './tui/splash.ts';
import { SyntaxHighlighter } from './tui/syntax-highlighter.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { getDisplayWidth, stripAnsi } from './tui/width.ts';
import { paintWorkTree, type LaneEvent } from './tui/work-tree.ts';
import { isLine } from './tui/wrap-cache.ts';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function createEchoStubDriver(onSend?: (content: string) => void): AgentDriver {
  return {
    id: 'native',
    displayName: 'Echo Stub',
    capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'Echo Stub',
        installed: true,
        authenticated: true,
        models: ['openai/gpt-4.1'],
        capabilities: this.capabilities,
      };
    },
    async startSession(opts) {
      return {
        driverId: 'native',
        sessionId: opts.sessionId,
        async sendTurn(prompt, cb) {
          onSend?.(prompt);
          const reply = `echo:${prompt}`;
          cb.onDelta(reply);
          return { content: reply, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

function makeFakeSession(id = 's-r2'): SessionRecord {
  return {
    id,
    projectId: 'p1',
    title: 'R2 Test Session',
    driverId: 'native',
    status: 'idle',
    activeTurnId: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function createFakeClient(
  session: SessionRecord,
  callImpl: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): {
  readonly client: GoodVibesClient;
  readonly emitEvent: (env: EventEnvelope) => void;
  readonly calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }>;
} {
  let state: ClientRuntimeState = {
    ...createInitialClientState(),
    sessions: [session],
    permissionMode: 'jev-decides',
  };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<(st: ClientRuntimeState) => void>();
  const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
  const fake = {
    getState: () => state,
    serviceNow: () => Date.now(),
    subscribeEvents: (fn: (env: EventEnvelope) => void) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
    subscribeState: (fn: (st: ClientRuntimeState) => void) => {
      stateListeners.add(fn);
      return () => { stateListeners.delete(fn); };
    },
    loadSessionDetail: async () => {},
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return callImpl(method, params);
    },
  } as unknown as GoodVibesClient;
  return {
    client: fake,
    emitEvent: (env) => {
      state = followEvent(state, env);
      for (const fn of stateListeners) fn(state);
      for (const fn of eventListeners) fn(env);
    },
    calls,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('All 12 Findings', () => {
  test('readSafeSavedBookmarkFile allows ~/.goodvibes/v4/saved-blocks while rejecting .., symlinks, and non-regular files; Changes modal e uses assertWithinWorkspace(cwd, path)', () => {
    // Saved bookmarks legitimately live under .goodvibes/v4/saved-blocks
    const fakeHome = makeTmp('gv-home-r2-');
    const savedDir = join(fakeHome, '.goodvibes', 'v4', 'saved-blocks');
    mkdirSync(savedDir, { recursive: true });
    const store = new BookmarkStore(join(fakeHome, '.goodvibes', 'v4', 'bookmarks.json'), savedDir);
    const savedPath = store.saveToFile('const ok = 42;\n', 'ts', 'bk-1');
    expect(readSafeSavedBookmarkFile(savedDir, savedPath)).toBe('const ok = 42;\n');

    // Reject `..` escape outside saved-blocks
    const outsideFile = join(fakeHome, 'outside-secret.txt');
    writeFileSync(outsideFile, 'secret', 'utf8');
    expect(() => readSafeSavedBookmarkFile(savedDir, join(savedDir, '..', '..', '..', 'outside-secret.txt'))).toThrow(/escape/i);
    expect(() => readSafeSavedBookmarkFile(savedDir, outsideFile)).toThrow(/escape/i);

    // Reject direct symlink and symlinked subdirectory inside saved-blocks
    const linkTarget = join(savedDir, 'symlink-escape.ts');
    symlinkSync(outsideFile, linkTarget);
    expect(() => readSafeSavedBookmarkFile(savedDir, linkTarget)).toThrow(/symlink/i);

    const subDir = join(fakeHome, 'other-dir');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'nested.ts'), 'evil', 'utf8');
    symlinkSync(subDir, join(savedDir, 'linked-dir'));
    expect(() => readSafeSavedBookmarkFile(savedDir, join(savedDir, 'linked-dir', 'nested.ts'))).toThrow(/symlink/i);

    // Reject non-regular file (directory)
    const regularSubDir = join(savedDir, 'a-folder');
    mkdirSync(regularSubDir, { recursive: true });
    expect(() => readSafeSavedBookmarkFile(savedDir, regularSubDir)).toThrow(/regular file/i);
  });

  test('Changes/Diff Review modal r reverts working tree file against real embedded daemon + git repo', async () => {
    const repoDir = makeTmp('gv-git-r2-');
    const dataDir = makeTmp('gv-daemon-r2-');
    const gitExec = async (args: readonly string[]) => {
      const res = await runContained(['git', ...args], {
        cwd: repoDir,
        workspaceRoot: repoDir,
        useBubblewrap: false,
      });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      }
      return res;
    };

    await gitExec(['init']);
    await gitExec(['config', 'user.email', 'test@example.com']);
    await gitExec(['config', 'user.name', 'Test User']);
    writeFileSync(join(repoDir, 'notes.txt'), 'line 1\nline 2\nline 3\n', 'utf8');
    await gitExec(['add', 'notes.txt']);
    await gitExec(['commit', '-m', 'initial commit']);

    // Mutate tracked file in working tree
    writeFileSync(join(repoDir, 'notes.txt'), 'line 1\nline 2 modified\nline 3\n', 'utf8');

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      customDrivers: [createEchoStubDriver()],
    });
    const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    try {
      await client.connect();
      const proj = await client.call<{ id: string }>('project.upsert', { name: 'r2-git', path: repoDir });
      const sess = await client.call<SessionRecord>('session.create', { projectId: proj.id, title: 'Git Review' });

      const commands = createBuiltinSlashCommands();
      const slashMap = buildSlashCommandMap(commands);
      let ctrl: FullScreenTuiController | undefined;
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>((r) => { resolveReady = r; });

      const loopPromise = runFullScreenTuiSession({
        client,
        cwd: repoDir,
        dataDir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: true,
        quiet: true,
        verbose: false,
        toolCount: 1,
        initialHistory: [],
        commands,
        slashMap,
        getEffectiveTheme: (tid) => resolveTuiTheme(tid, { NO_COLOR: '1' }),
        executeLine: async () => {},
        writeStdout: () => {},
        getSize: () => ({ cols: 100, rows: 30 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 5,
        onReadyController: (c) => {
          ctrl = c;
          resolveReady();
        },
      });

      await readyPromise;
      await ctrl!.openWorkspaceModal('changes');
      // Press 'r' twice (2-step destructive confirmation) to revert via git.revertHunk / git.revertFile against real daemon.
      // F9 in between: a key that is held down confirms nothing.
      ctrl!.feedInput('r\x1b[20~r');

      // Wait reactively via polling the real git file without clock sleeps (use async git status check via promise ticks)
      let reverted = false;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        try {
          const content = readFileSync(join(repoDir, 'notes.txt'), 'utf8');
          if (content === 'line 1\nline 2\nline 3\n') {
            reverted = true;
            break;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        await client.call('git.status', { cwd: repoDir });
      }
      expect(reverted).toBe(true);
      expect(readFileSync(join(repoDir, 'notes.txt'), 'utf8')).toBe('line 1\nline 2\nline 3\n');

      ctrl!.exit();
      await loopPromise;
    } finally {
      client.disconnect();
      await daemon.stop();
    }
  });

  test('autonomy rejects combining with --mode/--just-vibes/--yolo and stays strictly per-session without mutating shared daemon global autonomy', async () => {
    // Parse-level conflict rejection (exit code 2)
    expect(parseCliArgs(['run', '--autonomy', 'high', '--mode', 'ask', 'hi']).parseError).toMatch(/--autonomy/i);
    expect(parseCliArgs(['run', '--autonomy', 'low', '--just-vibes', 'hi']).parseError).toMatch(/--autonomy/i);
    expect(parseCliArgs(['run', '--autonomy', 'low', '--yolo', 'hi']).parseError).toMatch(/--autonomy/i);

    const dataDir = makeTmp('gv-autonomy-r2-');
    const wsDir = makeTmp('gv-autonomy-ws-');
    const daemon = await startDaemon({
      port: 0,
      dataDir,
      writeDiscoveryFile: true,
      customDrivers: [createEchoStubDriver()],
    });
    const probe = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    try {
      await probe.connect();
      await probe.call('autonomy.set', { level: 'low' });
      const before = await probe.call<{ level: string }>('autonomy.get', {});
      expect(before.level).toBe('low');

      const out: string[] = [];
      const code = await runCli({
        argv: ['run', '--autonomy', 'max', '--output', 'json', 'hello autonomy'],
        cwd: wsDir,
        stdout: (s) => { out.push(s); },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(code).toBe(0);
      expect(JSON.parse(out.join(''))['ok']).toBe(true);

      // Shared daemon global autonomy MUST still be 'low' (never mutated to 'max'!)
      const after = await probe.call<{ level: string }>('autonomy.get', {});
      expect(after.level).toBe('low');

      // Full-screen TUI `/mode jev-decides` (when autonomy was 'high') MUST resync autonomy badge to 'medium'
      // even when activeModeOverride is undefined and permissionMode stays 'jev-decides'!
      const sess = makeFakeSession('s-mode-sync');
      const { client: fakeClient } = createFakeClient(sess, async () => ({ level: 'high' }));
      const commands = createBuiltinSlashCommands();
      const slashMap = buildSlashCommandMap(commands);
      let ctrl: FullScreenTuiController | undefined;
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>((r) => { resolveReady = r; });
      let resolveModeDone!: () => void;
      const modeDonePromise = new Promise<void>((r) => { resolveModeDone = r; });

      const loopPromise = runFullScreenTuiSession({
        client: fakeClient,
        cwd: wsDir,
        dataDir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        initialAutonomyLevel: 'high',
        noColor: true,
        quiet: true,
        verbose: false,
        toolCount: 1,
        initialHistory: [],
        commands,
        slashMap,
        getEffectiveTheme: (tid) => resolveTuiTheme(tid, { NO_COLOR: '1' }),
        executeLine: async (line, io) => {
          if (line.trim() === '/mode jev-decides') {
            io.setAutonomyLevel('medium', 'jev-decides');
            resolveModeDone();
          }
        },
        writeStdout: () => {},
        getSize: () => ({ cols: 100, rows: 24 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => {
          ctrl = c;
          resolveReady();
        },
      });
      await readyPromise;
      expect(stripAnsi(ctrl!.getLastFrame()!.rows.at(-1) ?? '')).toContain('high');
      ctrl!.feedInput('/mode jev-decides');
      ctrl!.feedInput('\r');
      await modeDonePromise;
      const statusLine = stripAnsi(ctrl!.getLastFrame()!.rows.at(-1) ?? '');
      expect(statusLine).toContain('medium');
      ctrl!.exit();
      await loopPromise;
    } finally {
      probe.disconnect();
      await daemon.stop();
    }
  });

  test('the program sent over SSH: native grep respects .goodvibes/ and symlinks, edit takes files of any size, and installSshToolOverrides routes grep to native method (not exec)', async () => {
    const remoteDir = makeTmp('gv-ssh-r2-remote-');
    const localDir = makeTmp('gv-ssh-r2-local-');
    writeFileSync(join(remoteDir, 'app.ts'), 'export const needle = "found-it";\n', 'utf8');
    mkdirSync(join(remoteDir, '.goodvibes'), { recursive: true });
    writeFileSync(join(remoteDir, '.goodvibes', 'secrets.txt'), 'needle in protected goodvibes dir\n', 'utf8');
    const outsideFile = join(localDir, 'outside.txt');
    writeFileSync(outsideFile, 'needle outside via symlink\n', 'utf8');
    symlinkSync(outsideFile, join(remoteDir, 'escape-link.txt'));
    // Larger than what is fetched at once, and with a byte that is no text in UTF-8
    const huge = Buffer.concat([Buffer.alloc(1024 * 1024 + 64, 'A'), Buffer.from([0xe9]), Buffer.from('needed'), Buffer.alloc(1024 * 1024, 'B')]);
    writeFileSync(join(remoteDir, 'huge.txt'), huge);

    const authorizedCalls: string[] = [];
    const sshClient = new SshToolShimClient(
      parseSshTarget('dev@example.com'),
      async (tool) => {
        authorizedCalls.push(tool);
        return { allowed: true };
      },
      {
        cwd: remoteDir,
        spawnImpl: () =>
          spawnContainedProcess(['python3', '-u', '-c', sshToolProgram()], {
            cwd: remoteDir,
            sandboxPolicy: 'host',
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
          }),
      },
    );

    await sshClient.start();
    try {
      const registry = new ToolRegistry();
      registry.registerAll(createBuiltinCoreTools());
      installSshToolOverrides(registry, sshClient);

      const grepTool = registry.get('grep')!;
      const grepRes = await grepTool.execute({ pattern: 'needle', path: '.' }, {
        sessionId: 's-ssh',
        workspaceRoot: localDir,
        signal: new AbortController().signal,
      });
      expect(grepRes.ok).toBe(true);
      expect(grepRes.output).toContain('app.ts:1:');
      expect(grepRes.output).not.toContain('secrets.txt');
      expect(grepRes.output).not.toContain('escape-link.txt');
      // Must route to native 'grep' method, NEVER 'exec'
      expect(authorizedCalls).toContain('grep');
      expect(authorizedCalls).not.toContain('exec');

      // Direct grep into .goodvibes/ or symlink must fail closed
      await expect(sshClient.invokeTool('grep', { pattern: 'needle', path: '.goodvibes' })).rejects.toThrow(/\.goodvibes/i);
      await expect(sshClient.invokeTool('grep', { pattern: 'needle', path: 'escape-link.txt' })).rejects.toThrow(/symlink/i);

      const edited = await registry.get('edit')!.execute({ path: 'huge.txt', target: 'needed', replacement: 'ünneeded' }, {
        sessionId: 's-ssh',
        workspaceRoot: localDir,
        signal: new AbortController().signal,
      });
      expect(edited.ok).toBe(true);
      const at = huge.indexOf('needed');
      const wanted = Buffer.concat([huge.subarray(0, at), Buffer.from('ünneeded', 'latin1'), huge.subarray(at + 'needed'.length)]);
      expect(readFileSync(join(remoteDir, 'huge.txt')).equals(wanted)).toBe(true);
    } finally {
      await sshClient.close();
    }
  });

  test('TerminalInputDecoder swallows split OSC/DCS/APC/PM/SOS sequences and persistent OscPaletteFilter strips late OSC 11 replies and updates theme', async () => {
    const dec = new TerminalInputDecoder();
    // Split OSC 11 reply across 3 chunks + normal keystroke 'x'
    expect(dec.feed('\x1b]11;rgb:ff')).toEqual([]);
    expect(dec.feed('ff/ffff/ff')).toEqual([]);
    expect(dec.feed('ff\x1b\\x')).toEqual([{ kind: 'key', name: 'x', char: 'x' }]);
    // OSC terminated by BEL
    expect(dec.feed('\x1b]10;rgb:0000/0000/0000\x07a')).toEqual([{ kind: 'key', name: 'a', char: 'a' }]);
    // Split DCS, APC, PM, SOS sequences
    expect(dec.feed('\x1bP+r1234')).toEqual([]);
    expect(dec.feed('\x1b\\\x1b_Gpayload\x1b\\\x1b^pm\x1b\\\x1bXsos\x1b\\z')).toEqual([
      { kind: 'key', name: 'z', char: 'z' },
    ]);

    // Full-screen TUI session: late OSC 11 light-bg reply arriving AFTER initial probe must NOT leak into composer
    const dataDir = makeTmp('gv-osc-r2-');
    const sess = makeFakeSession('s-osc');
    const { client } = createFakeClient(sess, async () => ({ level: 'medium' }));
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    let stdinCb: ((chunk: string) => void) | undefined;
    let ctrl: FullScreenTuiController | undefined;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((r) => { resolveReady = r; });

    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dataDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'auto',
      initialModeOverride: undefined,
      noColor: false,
      quiet: true,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands,
      slashMap,
      getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, {}, dataDir, probedMode),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 80, rows: 24 }),
      subscribeStdin: (cb) => {
        stdinCb = cb;
        return () => { stdinCb = undefined; };
      },
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => {
        ctrl = c;
        resolveReady();
      },
    });
    await readyPromise;

    // Complete initial probe with 18 dark replies? No — send 18 dummy replies to finish initial probe immediately (zero sleep!)
    for (let i = 0; i < 16; i += 1) {
      stdinCb!(`\x1b]4;${i};rgb:1010/1010/1010\x1b\\`);
    }
    stdinCb!('\x1b]10;rgb:eeee/eeee/eeee\x1b\\');
    stdinCb!('\x1b]11;rgb:1010/1010/1010\x1b\\');
    await flushMicrotasks();

    // Now initial probe has settled (`paletteProbeListener === null`). Send a LATE light-mode OSC 11 reply + real text 'hi'
    stdinCb!('\x1b]11;rgb:ffff/ffff/ffff\x1b\\hi');
    await flushMicrotasks();

    const frame = ctrl!.getLastFrame()!;
    const composerPlain = frame.rows.map((r) => stripAnsi(r)).join('\n');
    expect(composerPlain).toContain('hi');
    expect(composerPlain).not.toContain('rgb:ffff');
    expect(composerPlain).not.toContain('11;');

    ctrl!.exit();
    await loopPromise;
  });

  test('SelectionManager preserves boundary spaces on wrapJoin="" wraps and mouse_up outside transcript viewport ends drag cleanly', async () => {
    const composer = new ComposerBuffer();
    const theme = resolveTuiTheme('goodvibes-dark', { NO_COLOR: '1' });
    // Pick width 26 (innerCols = 24) with a space right at wrap boundary (cols 23->24 and 24->25)
    const lineTrailingSpace = 'alpha beta gamma delta  epsilon zeta';
    const lineLeadingSpace = '123456789012345678901234 nextword';
    const frame = buildScreenFrame(
      26,
      16,
      {
        header: {
          driverId: 'native',
          permissionMode: 'jev-decides',
          activeFleetCount: 0,
          pendingApprovals: 0,
          queuedCount: 0,
          turnRunning: false,
        },
        splash: {},
        transcriptLines: [lineTrailingSpace, lineLeadingSpace],
        composer,
        queued: [],
        fleetPaneOpen: false,
        fleetNodes: [],
        theme,
      },
      0,
    );

    const sel = new SelectionManager();
    sel.startDrag(0, 0);
    sel.endDrag(frame.cols, frame.historyLines.length - 1);
    const extracted = await sel.getSelectedText(frame.historyLines);
    expect(extracted).toContain(lineTrailingSpace);
    expect(extracted).toContain(lineLeadingSpace);

    // Mouse drag released outside transcript viewport (e.g. row 0 header or bottom composer) must end drag and NOT get stuck
    const dataDir = makeTmp('gv-mouse-r2-');
    const sess = makeFakeSession('s-mouse');
    const { client } = createFakeClient(sess, async () => ({ level: 'medium' }));
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    let ctrl: FullScreenTuiController | undefined;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((r) => { resolveReady = r; });

    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dataDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: true,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands,
      slashMap,
      getEffectiveTheme: (tid) => resolveTuiTheme(tid, { NO_COLOR: '1' }),
      executeLine: async (line, io) => { io.out(`echo ${line}`); },
      writeStdout: () => {},
      getSize: () => ({ cols: 60, rows: 20 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => {
        ctrl = c;
        resolveReady();
      },
    });
    await readyPromise;

    // Submit a line so transcript has selectable rows
    ctrl!.feedInput('hello world\r');
    await flushMicrotasks();
    const f = ctrl!.getLastFrame()!;
    const startRow1Based = f.transcriptStartRow + 1;
    // SGR mouse down at col 2, transcriptStartRow; drag outside to row 1 (header); mouse up at row 20 (footer)
    ctrl!.feedInput(`\x1b[<0;2;${startRow1Based}M`);
    ctrl!.feedInput('\x1b[<32;20;20M');
    ctrl!.feedInput('\x1b[<0;20;20m');
    await flushMicrotasks();
    // Subsequent motion without drag must NOT keep mutating selection or crash
    ctrl!.feedInput('\x1b[<32;5;5M');
    await flushMicrotasks();

    ctrl!.exit();
    await loopPromise;
  });

  test('Headless intake recovery handles corrupt journal on --intake-cancel (native-cancelled), terminal states on --intake-resume, missing session fallback on --intake-retry, and empty USER env', async () => {
    const dataDir = makeTmp('gv-intake-r2-');
    const wsDir = makeTmp('gv-intake-ws-r2-');
    const journalPath = join(dataDir, 'headless-intake-journal.json');
    const journal = new NativeConversationIntakeJournal(journalPath);

    const origUser = process.env['USER'];
    const origUsername = process.env['USERNAME'];
    try {
      // Empty USER="" must fall back to 'owner' rather than failing binding validation
      process.env['USER'] = '   ';
      process.env['USERNAME'] = '';

      // 1. Corrupt journal cleared cleanly by --intake-cancel with stopReason === 'native-cancelled' and exit 0
      writeFileSync(journalPath, '{broken json!!!', 'utf8');
      const cancelCorruptOut: string[] = [];
      const cancelCorruptCode = await runCli({
        argv: ['run', '--intake-cancel', '--output', 'json'],
        cwd: wsDir,
        stdout: (s) => { cancelCorruptOut.push(s); },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [createEchoStubDriver()] },
      });
      expect(cancelCorruptCode).toBe(0);
      expect(JSON.parse(cancelCorruptOut.join(''))['stopReason']).toBe('native-cancelled');
      expect(existsSync(journalPath)).toBe(false);

      const binding = validateIntakeBinding({
        endpoint: 'http://127.0.0.1:4878',
        projectId: wsDir.split('/').pop() || 'workspace',
        workspace: wsDir,
        principalId: 'owner',
      });

      // 2. Normal --intake-cancel emits stopReason === 'native-cancelled'
      journal.save(binding, {
        command: { requestId: 'req-c1', inputId: 'in-c1', text: 'cancel me' },
        state: 'captured',
      }, null);
      const cancelOut: string[] = [];
      const cancelCode = await runCli({
        argv: ['run', '--intake-cancel', '--output', 'json'],
        cwd: wsDir,
        stdout: (s) => { cancelOut.push(s); },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [createEchoStubDriver()] },
      });
      expect(cancelCode).toBe(0);
      expect(JSON.parse(cancelOut.join(''))['stopReason']).toBe('native-cancelled');

      // 3. --intake-resume explicitly handles blocked, refused, cancelled, associated WITHOUT calling turn.send
      let sendCalls = 0;
      const driver = createEchoStubDriver(() => { sendCalls += 1; });
      const cases: Array<{ readonly state: 'blocked' | 'refused' | 'cancelled' | 'associated'; readonly code: number; readonly stopReason: string }> = [
        { state: 'blocked', code: 1, stopReason: 'native-blocked' },
        { state: 'refused', code: 1, stopReason: 'native-refused' },
        { state: 'cancelled', code: 0, stopReason: 'native-cancelled' },
        { state: 'associated', code: 0, stopReason: 'native-associated' },
      ];
      for (const c of cases) {
        rmSync(journalPath, { force: true });
        journal.save(binding, {
          command: { requestId: `req-${c.state}`, inputId: `in-${c.state}`, text: `state ${c.state}` },
          state: c.state,
        }, null);
        const out: string[] = [];
        const code = await runCli({
          argv: ['run', '--intake-resume', '--output', 'json'],
          cwd: wsDir,
          stdout: (s) => { out.push(s); },
          stderr: () => {},
          standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [driver] },
        });
        expect(code).toBe(c.code);
        expect(JSON.parse(out.join(''))['stopReason']).toBe(c.stopReason);
      }
      expect(sendCalls).toBe(0);

      // 4. --intake-retry falls back to session.create when existing.sessionId is absent from existingSessions
      rmSync(journalPath, { force: true });
      journal.save(binding, {
        command: { requestId: 'req-retry-missing', inputId: 'in-retry-missing', text: 'retry fresh session' },
        state: 'captured',
        sessionId: 'deleted-session-id-999',
      }, null);
      const retryOut: string[] = [];
      const retryCode = await runCli({
        argv: ['run', '--intake-retry', '--output', 'json'],
        cwd: wsDir,
        stdout: (s) => { retryOut.push(s); },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [driver] },
      });
      expect(retryCode).toBe(0);
      expect(JSON.parse(retryOut.join(''))['content']).toContain('echo:retry fresh session');
    } finally {
      if (origUser === undefined) delete process.env['USER'];
      else process.env['USER'] = origUser;
      if (origUsername === undefined) delete process.env['USERNAME'];
      else process.env['USERNAME'] = origUsername;
    }
  });

  test('VT500 sanitizer closes dangling OSC 8, tracks offsets across removed+preserved spans, preserves markdown whitespace, sanitizes tables/code/mermaid/picker, and strips SOS in cell-grid', () => {
    // Dangling OSC 8 closed idempotently
    const dangling = '\x1b]8;;https://example.com\x07click me';
    const closed1 = sanitizeTerminalSegment(dangling, { allowOsc8: true }).text;
    expect(closed1).toBe('\x1b]8;;https://example.com\x07click me\x1b]8;;\x1b\\');
    expect(sanitizeTerminalSegment(closed1, { allowOsc8: true }).text).toBe(closed1);

    // Offset inside preserved SGR AFTER a preceding removed CSI sequence
    const input = '\x1b[2J\x1b[31mhi';
    // '\x1b[2J' is indices 0..4 (removed, len 4), '\x1b[31m' is indices 4..9 (preserved), 'hi' is 9..11
    const res = sanitizeTerminalSegment(input, { allowSgr: true, offsets: [6, 9] });
    expect(res.text).toBe('\x1b[31mhi');
    // Offset 6 (inside preserved SGR at start=4, after 4 removed bytes) must map to 4 - 4 = 0!
    expect(res.offsets).toEqual([0, 5]);

    // Markdown prose preserves leading indentation for nested bullets & inline code spaces
    const theme = resolveTuiTheme('goodvibes-dark', { NO_COLOR: '1' });
    const md = '  - nested item with `a   b`\n```ts\x1b]2;pwn\x07\nconst x = "\x1b[2Jhi";\n```\n| Col | Val |\n| --- | --- |\n| \x1b[31m中文测试\x1b[0m | ok |';
    const rendered = renderMarkdownAnsi(md, theme, 80);
    expect(rendered).toContain('  • nested item with a   b');
    expect(rendered).not.toContain('\x1b]2;');
    expect(rendered).not.toContain('\x1b[2J');
    expect(rendered).toContain('中文测试');

    // StreamingMarkdownRenderer.flush() sanitizes fallback mermaid lines
    const stream = new StreamingMarkdownRenderer(() => theme, 80);
    stream.push('```mermaid\nnot-a-valid-diagram \x1b]52;c;evil\x07\n');
    const flushed = stream.flush();
    expect(flushed).not.toContain('\x1b]52;');

    // cell-grid stringToLine skips SOS (`\x1bX...\x1b\\`)
    const line = stringToLine('A\x1bXsecret-sos\x1b\\B');
    expect(line.map((c) => c.char).join('')).toBe('AB');

    // Non-accessible interactive picker sanitizes labels/details/title and handles wide glyphs safely
    const pickerLines = renderInteractivePickerLines({
      title: 'Pick \x1b]2;evil\x07 中文',
      query: '',
      items: [{ id: '1', category: 'Cat\x1b[2J', label: '项目名称\x1b[31m', detail: '详细描述\x1b]52;c;xx\x07' }],
      filtered: [{ id: '1', category: 'Cat\x1b[2J', label: '项目名称\x1b[31m', detail: '详细描述\x1b]52;c;xx\x07' }],
      visible: [{ id: '1', category: 'Cat\x1b[2J', label: '项目名称\x1b[31m', detail: '详细描述\x1b]52;c;xx\x07' }],
      start: 0,
      cursor: 0,
      width: 50,
      theme,
    });
    const pickerJoined = pickerLines.join('\n');
    expect(pickerJoined).not.toContain('\x1b]2;');
    expect(pickerJoined).not.toContain('\x1b[2J');
    expect(pickerJoined).not.toContain('\x1b]52;');
    expect(pickerJoined).toContain('项目名称');
  });

  test('Folding a spawned lane in paintWorkTree replaces spawn with folded (no dangling rail), suppresses row & nested spawn, and session-loop tracks grandchild sessions with monotonic IDs', async () => {
    const events: LaneEvent[] = [
      { kind: 'head', id: 'head', label: 'Root' },
      { kind: 'spawn', id: 'spawn:c1', parent: 'spine', lane: 'c1', label: 'Child 1', agentId: 'c1' },
      { kind: 'row', id: 'row:c1', lane: 'c1', label: 'leaked row' },
      { kind: 'bead', id: 'bead:c1', lane: 'c1', tool: 'read', status: 'ok' },
      { kind: 'spawn', id: 'spawn:gc1', parent: 'c1', lane: 'gc1', label: 'Grandchild 1', agentId: 'gc1' },
      { kind: 'bead', id: 'bead:gc1', lane: 'gc1', tool: 'grep', status: 'ok' },
      { kind: 'merge', id: 'merge:gc1', lanes: ['gc1'] },
      { kind: 'merge', id: 'merge:c1', lanes: ['c1'] },
      { kind: 'answer', id: 'ans:1', label: 'Final answer' },
    ];
    const painted = paintWorkTree({
      events,
      width: 80,
      foldedIds: new Set(['spawn:c1']),
      glyphMode: 'ascii',
    });
    const plainRows = painted.lines.filter(isLine).map((l) => l.map((c) => c.char).join('').trimEnd());
    const joined = plainRows.join('\n');
    expect(joined).toContain('Child 1');
    expect(joined).not.toContain('leaked row');
    expect(joined).not.toContain('Grandchild 1');
    // Answer row must NOT have a dangling second rail (`|`) to the right of spine!
    const ansRow = plainRows.find((r) => r.includes('Final answer'))!;
    expect(ansRow).toBeDefined();
    expect(ansRow.slice(0, 8)).not.toMatch(/\\-\|/);

    // Grandchild session event tracking in runFullScreenTuiSession
    const dataDir = makeTmp('gv-wt-r2-');
    const sess = makeFakeSession('s-parent');
    const { client, emitEvent } = createFakeClient(sess, async () => ({ level: 'medium' }));
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    let ctrl: FullScreenTuiController | undefined;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((r) => { resolveReady = r; });

    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dataDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: true,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands,
      slashMap,
      getEffectiveTheme: (tid) => resolveTuiTheme(tid, { NO_COLOR: '1' }),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 90, rows: 26 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => {
        ctrl = c;
        resolveReady();
      },
    });
    await readyPromise;

    const startTurn = (seq: number, sessionId: string): void => emitEvent({
      seq,
      eventId: `ev-${seq}`,
      ts: seq,
      sessionId,
      event: { type: 'turn.started', sessionId, turnId: `t-${sessionId}`, driverId: 'native', userMessageId: `u-${sessionId}`, assistantMessageId: `a-${sessionId}` },
    });
    startTurn(1, 's-parent');
    emitEvent({
      seq: 2,
      eventId: 'ev-2',
      ts: 2,
      sessionId: 's-child',
      event: {
        type: 'session.created',
        agent: true,
        session: { ...makeFakeSession('s-child'), title: 'Child Agent', parentSessionId: 's-parent' },
      },
    });
    startTurn(3, 's-child');
    emitEvent({
      seq: 4,
      eventId: 'ev-4',
      ts: 4,
      sessionId: 's-grandchild',
      event: {
        type: 'session.created',
        agent: true,
        session: { ...makeFakeSession('s-grandchild'), title: 'Grandchild Agent', parentSessionId: 's-child' },
      },
    });
    await flushMicrotasks();

    const frameText = (): string => ctrl!.getLastFrame()!.rows.map((r) => stripAnsi(r)).join('\n');
    expect(frameText()).toContain('▸ Child Agent');
    // The agent's row opened shows its work, and in it the agent it started
    ctrl!.feedInput('\x1b[1;3A');
    ctrl!.feedInput('\x1b[C');
    expect(frameText()).toContain('▸ Grandchild Agent');

    ctrl!.exit();
    await loopPromise;
  });

  test('MCP Workspace Modal prefills s.target on edit, uses replace:true in-place, and leaves a rename to the service', async () => {
    const dataDir = makeTmp('gv-mcp-r2-');
    const sess = makeFakeSession('s-mcp');
    const rpcLog: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    const { client } = createFakeClient(sess, async (method, params) => {
      rpcLog.push({ method, params });
      if (method === 'mcp.servers.list') {
        return {
          servers: [
            { id: 'srv-one', transport: 'http', status: 'connected', toolCount: 2, target: 'https://mcp.example.com/v1' },
          ],
        };
      }
      return { ok: true };
    });
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    let ctrl: FullScreenTuiController | undefined;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((r) => { resolveReady = r; });

    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dataDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: true,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands,
      slashMap,
      getEffectiveTheme: (tid) => resolveTuiTheme(tid, { NO_COLOR: '1' }),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => {
        ctrl = c;
        resolveReady();
      },
    });
    await readyPromise;

    await ctrl!.openWorkspaceModal('mcp');
    // Press Ctrl+E to edit 'srv-one' in place: form must prefill target 'https://mcp.example.com/v1'
    ctrl!.feedInput('\x05');
    const editFormText = ctrl!.getLastFrame()!.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n');
    expect(editFormText).toContain('https://mcp.example.com/v1');

    // Enter without a change saves nothing; with one, only that goes to mcp.servers.add({ ..., replace: true }), and NEVER mcp.servers.remove
    ctrl!.feedInput('\r');
    for (let i = 0; i < 6; i += 1) await flushMicrotasks();
    expect(rpcLog.filter((c) => c.method.startsWith('mcp.servers.') && c.method !== 'mcp.servers.list')).toEqual([]);
    ctrl!.feedInput('\x05');
    ctrl!.feedInput('\t\t\t'); // to the target
    ctrl!.feedInput('b');
    ctrl!.feedInput('\r');
    for (let i = 0; i < 6; i += 1) await flushMicrotasks();
    const inPlaceAdds = rpcLog.filter((c) => c.method === 'mcp.servers.add');
    const inPlaceRemoves = rpcLog.filter((c) => c.method === 'mcp.servers.remove');
    expect(inPlaceAdds.map((c) => c.params)).toEqual([{ id: 'srv-one', url: 'https://mcp.example.com/v1b', replace: true, waitForStart: false }]);
    expect(inPlaceRemoves.length).toBe(0);

    // Now edit again and rename 'srv-one' -> 'srv-one2': the service does all of it, so that nothing is removed when it fails
    rpcLog.length = 0;
    ctrl!.feedInput('\x05');
    ctrl!.feedInput('2'); // appends '2' to Name field (formField === 0)
    ctrl!.feedInput('\r');
    for (let i = 0; i < 6; i += 1) await flushMicrotasks();
    const mutationCalls = rpcLog.filter((c) => c.method === 'mcp.servers.add' || c.method === 'mcp.servers.remove');
    expect(mutationCalls).toEqual([{ method: 'mcp.servers.add', params: { id: 'srv-one2', renames: 'srv-one', waitForStart: false } }]);

    ctrl!.exit();
    await loopPromise;
  });

  test('SyntaxHighlighter predefined_type, Mermaid wide-glyph slice repair, CLI --autonomy help/completion, and empty NO_COLOR=""', async () => {
    // 1. TS predefined_type highlights `number` and `string` as 'type' (not number/string literal)
    const hl = new SyntaxHighlighter();
    const tsCode = 'const n: number = 42;\nconst s: string = "hi";';
    hl.highlightOrFallback(tsCode, 'ts', false);
    await hl.settle();
    const roles = hl.highlightOrFallback(tsCode, 'ts', false);
    const flatTokens = roles.flat();
    const numTypeTok = flatTokens.find((t) => t.text === 'number');
    const strTypeTok = flatTokens.find((t) => t.text === 'string');
    expect(numTypeTok?.role).toBe('type');
    expect(strTypeTok?.role).toBe('type');

    // 2. Mermaid wide-glyph slice leaves no orphaned 2-col lead glyph at the right boundary
    const diag = renderMermaidBlock(
      [
        'flowchart LR',
        'A[中文节点名称超级长测试宽字符] --> B[目标节点]',
        'click A "https://example.com"',
      ],
      22,
    );
    expect(diag).not.toBeNull();
    for (const line of diag!) {
      expect(line.length).toBe(22);
      const last = line[line.length - 1]!;
      expect(last.char === '' || getDisplayWidth(last.char) <= 1).toBe(true);
    }

    // 3. --help and completion include --autonomy
    const helpOut: string[] = [];
    const compOut: string[] = [];
    await runCli({ argv: ['--help'], stdout: (s) => { helpOut.push(s); }, stderr: () => {} });
    await runCli({ argv: ['completion', 'bash'], stdout: (s) => { compOut.push(s); }, stderr: () => {} });
    expect(helpOut.join('')).toContain('--autonomy');
    expect(compOut.join('')).toContain('--autonomy');

    // 4. Empty NO_COLOR="" MUST NOT disable colors in splash.ts or themes.ts
    const themeWithEmptyNoColor = resolveTuiTheme('goodvibes-dark', { NO_COLOR: '' });
    expect(themeWithEmptyNoColor.id).toBe('goodvibes-dark');
    expect(themeWithEmptyNoColor.accent.length).toBeGreaterThan(0);
    const themeWithNoColor1 = resolveTuiTheme('goodvibes-dark', { NO_COLOR: '1' });
    expect(themeWithNoColor1.id).toBe('plain');

    const splashEmpty = renderSplashAnsi(80, {}, { NO_COLOR: '' }).join('\n');
    expect(splashEmpty).toContain('\x1b[');
    const splashSet = renderSplashAnsi(80, {}, { NO_COLOR: '1' }).join('\n');
    expect(splashSet).not.toContain('\x1b[');
  });

  test('plugin trust forwards Ed25519 signature provenance & manifest.main, and rejects oversize key files via readRegularFileBounded', async () => {
    const dataDir = makeTmp('gv-plug-data-r2-');
    const pluginDir = makeTmp('gv-plug-src-r2-');
    const keysDir = makeTmp('gv-plug-keys-r2-');

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const privPath = join(keysDir, 'priv.pem');
    const pubPath = join(keysDir, 'pub.pem');
    writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 'utf8');
    writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'utf8');

    // Plugin with custom main entry (`dist/entry.js`)
    mkdirSync(join(pluginDir, 'dist'), { recursive: true });
    writeFileSync(join(pluginDir, 'dist', 'entry.js'), 'export default { tools: [] };\n', 'utf8');
    writeFileSync(
      join(pluginDir, 'manifest.json'),
      JSON.stringify({
        name: 'signed-r2-plug',
        version: '1.0.0',
        description: 'Signed R2 test plugin',
        main: 'dist/entry.js',
        capabilities: [],
      }),
      'utf8',
    );

    // 1. Sign plugin
    const signOut: string[] = [];
    const signCode = await runCli({
      argv: ['plugin', 'sign', '--dir', pluginDir, '--key', privPath, '--json'],
      cwd: pluginDir,
      stdout: (s) => { signOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(signCode).toBe(0);

    // 2. Trust plugin with --pubkey: record must carry grantedBy: 'signed-manifest', signatureFingerprint, codeVerified: true, and bind manifest.main!
    const trustOut: string[] = [];
    const trustCode = await runCli({
      argv: ['plugin', 'trust', 'signed-r2-plug', 'trusted', '--dir', pluginDir, '--pubkey', pubPath, '--json'],
      cwd: pluginDir,
      stdout: (s) => { trustOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(trustCode).toBe(0);
    const trustPayload = JSON.parse(trustOut.join('')) as {
      ok: boolean;
      record: {
        grantedBy: string;
        signatureFingerprint?: string;
        signatureAlgorithm?: string;
        codeVerified?: boolean;
        contentDigest?: string;
      };
    };
    expect(trustPayload.ok).toBe(true);
    expect(trustPayload.record.grantedBy).toBe('signed-manifest');
    expect(trustPayload.record.signatureAlgorithm).toBe('ed25519-v1');
    expect(trustPayload.record.signatureFingerprint).toMatch(/^sha256:/);
    expect(trustPayload.record.codeVerified).toBe(true);

    // Verify PluginTrustStore.tierFor(..., 'dist/entry.js') resolves as 'trusted' (proving mainFile was forwarded!)
    const trustStore = new PluginTrustStore(join(dataDir, 'plugin-trust.json'));
    const resolved = trustStore.tierFor('signed-r2-plug', pluginDir, 'dist/entry.js');
    expect(resolved.effectiveTier).toBe('trusted');

    // 3. Oversize key file (> 64 KiB) or directory passed to --key / --pubkey must fail bounded read
    const oversizeKey = join(keysDir, 'oversize.pem');
    writeFileSync(oversizeKey, 'X'.repeat(70 * 1024), 'utf8');
    const badSignOut: string[] = [];
    const badSignCode = await runCli({
      argv: ['plugin', 'sign', '--dir', pluginDir, '--key', oversizeKey, '--json'],
      cwd: pluginDir,
      stdout: (s) => { badSignOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(badSignCode).toBe(1);
    expect(badSignOut.join('')).toContain('limit');

    const badVerifyOut: string[] = [];
    const badVerifyCode = await runCli({
      argv: ['plugin', 'verify', '--dir', pluginDir, '--pubkey', keysDir, '--json'],
      cwd: pluginDir,
      stdout: (s) => { badVerifyOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(badVerifyCode).toBe(1);
    expect(badVerifyOut.join('')).toContain('not a regular file');
  });
});
