import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { AutonomyLevel, EventEnvelope, PermissionMode, SessionRecord } from '@goodvibes/contracts';
import { startDaemon, type RunningDaemon } from '@goodvibes/daemon';
import { createInlineLineCompleter, runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { followEvent } from './test-live-state.ts';
import { stringToLine } from './tui/cell-grid.ts';
import { TerminalInputDecoder } from './tui/compositor.ts';
import { placeDisplayText, renderMermaidBlock } from './tui/mermaid.ts';
import { OscPaletteFilter, sweepPaletteReplies, type OscReplyEvent } from './tui/palette-probe.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { getDisplayWidth, stripAnsi } from './tui/width.ts';

const tmpDirs: string[] = [];
const daemons: RunningDaemon[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop();
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakeSession(id: string, title = 'R6 Session'): SessionRecord {
  return {
    id,
    projectId: 'proj-r6',
    title,
    driverId: 'native',
    model: 'gpt-5',
    status: 'idle',
    activeTurnId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeHarnessClient(
  initialState: ClientRuntimeState,
  callImpl?: (method: string, params: unknown) => Promise<unknown>,
): {
  readonly client: GoodVibesClient;
  readonly state: ClientRuntimeState;
  readonly emitEvent: (env: EventEnvelope) => void;
  readonly updateState: (patch: Partial<ClientRuntimeState>) => void;
  readonly calls: Array<{ readonly method: string; readonly params: unknown }>;
} {
  let state: ClientRuntimeState = { ...initialState };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<(st: ClientRuntimeState) => void>();
  const calls: Array<{ readonly method: string; readonly params: unknown }> = [];

  const client = {
    getState: () => state,
    subscribeEvents: (fn: (env: EventEnvelope) => void) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
    subscribeState: (fn: (st: ClientRuntimeState) => void) => {
      stateListeners.add(fn);
      return () => { stateListeners.delete(fn); };
    },
    loadSessionDetail: async () => {},
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (callImpl) return callImpl(method, params);
      return {};
    },
  } as unknown as GoodVibesClient;

  return {
    client,
    get state() {
      return state;
    },
    emitEvent: (env: EventEnvelope) => {
      state = followEvent(state, env);
      for (const fn of stateListeners) fn(state);
      for (const fn of eventListeners) fn(env);
    },
    updateState: (patch: Partial<ClientRuntimeState>) => {
      state = { ...state, ...patch };
      for (const fn of stateListeners) fn(state);
    },
    calls,
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('tui session sync', () => {
  test('Full-screen TUI syncs session/mode/autonomy mutations back via onSessionChanged, onModeOverrideChanged, onAutonomyLevelChanged across Shift+Tab, __modal:mode, __modal:autonomy, /setup, and __modal:sessions', async () => {
    const dir = makeTmpDir('gv-r6-sync-');
    const sess1 = makeFakeSession('sess-r6-1', 'Primary Session');
    const sess2 = makeFakeSession('sess-r6-2', 'Secondary Branch');
    const harness = makeHarnessClient(
      {
        ...createInitialClientState(),
        connection: 'connected',
        cursor: 1,
        permissionMode: 'ask',
        autonomyLevel: 'low',
        sessions: [sess1, sess2],
        messagesBySession: { [sess1.id]: [], [sess2.id]: [] },
      },
      async (method) => {
        if (method === 'settings.list') return { settings: {} };
        return { ok: true };
      },
    );

    const hostState: {
      sessionId: string;
      modeOverride: PermissionMode | undefined;
      autonomyLevel: AutonomyLevel | undefined;
    } = {
      sessionId: sess1.id,
      modeOverride: 'ask',
      autonomyLevel: 'low',
    };
    const pendingShellContext: string[] = ['<shell_context command="pwd" exitCode="0">/tmp</shell_context>'];
    const modeEvents: Array<PermissionMode | undefined> = [];
    const autonomyEvents: Array<AutonomyLevel | undefined> = [];
    const sessionEvents: string[] = [];

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const cmds = createBuiltinSlashCommands();

    const loopPromise = runFullScreenTuiSession({
      client: harness.client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess1,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: hostState.modeOverride,
      initialAutonomyLevel: hostState.autonomyLevel,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 4,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
      onSessionChanged: (id) => {
        sessionEvents.push(id);
        hostState.sessionId = id;
        hostState.modeOverride = undefined;
        hostState.autonomyLevel = undefined;
        pendingShellContext.length = 0;
      },
      onModeOverrideChanged: (mode) => {
        modeEvents.push(mode);
        hostState.modeOverride = mode;
      },
      onAutonomyLevelChanged: (level) => {
        autonomyEvents.push(level);
        hostState.autonomyLevel = level;
      },
    });
    await readyPromise;

    // 1. Shift+Tab (`mode.cycle`): low (ask) -> medium (jev-decides)
    ctrl!.feedInput('\x1b[Z');
    await flushMicrotasks();
    expect(hostState.autonomyLevel).toBe('medium');
    expect(hostState.modeOverride).toBe('jev-decides');

    // 2. Command Palette -> `__modal:mode` -> switch to read-only `plan`
    ctrl!.feedInput('\x0b'); // Ctrl+K
    ctrl!.feedInput('Switch Permission Mode\r');
    await flushMicrotasks();
    ctrl!.feedInput('plan\r');
    await flushMicrotasks();
    expect(hostState.modeOverride).toBe('plan');
    expect(hostState.autonomyLevel).toBe('off');

    // 3. Command Palette -> `__modal:autonomy` -> interactive Autonomy Slider (`off` -> right x3 -> `high`)
    ctrl!.feedInput('\x0b');
    ctrl!.feedInput('Autonomy Slider\r');
    await flushMicrotasks();
    ctrl!.feedInput('\x1b[C\x1b[C\x1b[C\r');
    await flushMicrotasks();
    expect(hostState.autonomyLevel).toBe('high');
    expect(hostState.modeOverride).toBe('jev-decides');

    // 4. Onboarding Wizard (`/setup`) -> navigate to `safety` topic (index 4), cycle autonomy (`high` -> `max`), Ctrl+S save
    const setupPromise = ctrl!.openWorkspaceModal('setup');
    await flushMicrotasks();
    ctrl!.feedInput('\x1b[C\x1b[C\x1b[C\x1b[C'); // 4 right arrows -> safety topic (field 0 = autonomy)
    ctrl!.feedInput(' '); // cycle autonomy: high -> max
    ctrl!.feedInput('\x13'); // Ctrl+S save
    await setupPromise;
    await flushMicrotasks();
    expect(hostState.autonomyLevel).toBe('max');
    expect(hostState.modeOverride).toBe('just-vibes');

    // 5. Command Palette -> `__modal:sessions` -> switch to `sess-r6-2`
    expect(pendingShellContext.length).toBe(1);
    ctrl!.feedInput('\x0b');
    ctrl!.feedInput('Switch Session\r');
    await flushMicrotasks();
    ctrl!.feedInput('Secondary Branch\r');
    await flushMicrotasks();
    expect(sessionEvents).toContain(sess2.id);
    expect(hostState.sessionId).toBe(sess2.id);
    expect(hostState.modeOverride).toBeUndefined();
    expect(hostState.autonomyLevel).toBeUndefined();
    expect(pendingShellContext.length).toBe(0);
    expect(modeEvents).toContain('plan');
    expect(autonomyEvents).toContain('off');

    ctrl!.exit();
    await loopPromise;
  });

  test('Inline TUI `__modal:sessions` resets stale `activeAutonomyLevel` and `inlineDeltaDedup` via `buildCmdContext().setSessionId`', async () => {
    const dir = makeTmpDir('gv-r6-inline-sess-');
    const daemon = await startDaemon({ dataDir: dir, port: 0 });
    daemons.push(daemon);

    // Pre-create two sessions on the real daemon whose global autonomy is `medium` (`jev-decides`)
    const bootClient = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    await bootClient.connect();
    await bootClient.call('autonomy.set', { level: 'medium' });
    const proj = await bootClient.call<{ id: string }>('project.upsert', { name: 'r6-inline', path: dir });
    const s1 = await bootClient.call<SessionRecord>('session.create', {
      projectId: proj.id,
      title: 'Inline First Session',
      driverId: 'native',
    });
    const s2 = await bootClient.call<SessionRecord>('session.create', {
      projectId: proj.id,
      title: 'Inline Second Session',
      driverId: 'native',
    });
    bootClient.disconnect();

    const stdinStream = new PassThrough();
    let stdoutBuf = '';
    let pickerStep = 0;

    // Launch inline accessible TUI pinned to s1 with `--autonomy high` (same permissionMode `jev-decides`
    // as daemon's `medium`, so a stale `activeAutonomyLevel` would visibly stay `high` after switching!).
    const cliPromise = runCli({
      argv: ['--no-alt-screen', '--accessible', '--resume', s1.id, '--autonomy', 'high'],
      cwd: dir,
      isTty: true,
      stdin: stdinStream,
      stdout: (chunk) => { stdoutBuf += chunk; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir: dir },
      pickerImpl: async (opts) => {
        pickerStep += 1;
        if (pickerStep === 1) {
          return opts.items.find((i) => i.id === '__modal:sessions') ?? null;
        }
        if (pickerStep === 2) {
          return opts.items.find((i) => i.id === s2.id) ?? null;
        }
        return null;
      },
    });

    // Wait for initial inline prompt via microtask/event yield without using timers/sleeps
    await new Promise<void>((resolveReady) => {
      const check = (): void => {
        if (stdoutBuf.includes('gv> ')) {
          resolveReady();
        } else {
          setImmediate(check);
        }
      };
      setImmediate(check);
    });

    // Startup status reflects `--autonomy high`
    expect(stripAnsi(stdoutBuf).toLowerCase()).toContain('high');
    const beforeSwitchLen = stdoutBuf.length;

    // Open Command Palette (`/menu`) -> `__modal:sessions` -> select `s2` -> then `/exit`
    stdinStream.write('/menu\n');
    await new Promise<void>((resolveSwitched) => {
      const check = (): void => {
        if (pickerStep >= 2 && stdoutBuf.slice(beforeSwitchLen).includes('gv> ')) {
          resolveSwitched();
        } else {
          setImmediate(check);
        }
      };
      setImmediate(check);
    });
    stdinStream.write('/exit\n');
    stdinStream.end();

    const exitCode = await cliPromise;
    expect(exitCode).toBe(0);

    // Status bar printed right after switching to s2 MUST reflect daemon's `medium`, NOT stale `high`!
    const afterSwitchOut = stripAnsi(stdoutBuf.slice(beforeSwitchLen)).toLowerCase();
    expect(afterSwitchOut).toContain('medium');
    expect(afterSwitchOut).not.toContain('high');
  });

  test('Inline & accessible `@file` tab completer rejects/sanitizes OSC 52, CSI, C0/C1, and BiDi escape-bearing filenames', () => {
    const dir = makeTmpDir('gv-r6-complete-');
    writeFileSync(join(dir, 'safe.ts'), 'export const ok = true;\n', 'utf8');
    writeFileSync(join(dir, 'evil\x1b]52;c;cHduZWQ=\x07.ts'), 'bad\n', 'utf8');
    writeFileSync(join(dir, 'x\x1b[2J.ts'), 'bad\n', 'utf8');
    writeFileSync(join(dir, 'bidi\u202espoof.ts'), 'bad\n', 'utf8');

    const cmds = createBuiltinSlashCommands();
    const completer = createInlineLineCompleter({
      getCwd: () => dir,
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
    });

    const [allMatches, origLine] = completer('inspect @');
    expect(origLine).toBe('inspect @');
    expect(allMatches).toContain('inspect @safe.ts');
    for (const m of allMatches) {
      expect(m).not.toContain('\x1b');
      expect(m).not.toContain('\x07');
      expect(m).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
    }

    const [evilMatches] = completer('@evil');
    expect(evilMatches).toEqual([]);
    const [csiMatches] = completer('@x');
    expect(csiMatches).toEqual([]);
    const [bidiMatches] = completer('@bidi');
    expect(bidiMatches).toEqual([]);
  });

  test('Stateless `sweepPaletteReplies` & hardened `OscPaletteFilter` handle late OSC replies, truncated OSC + typing/Esc, and rapid Alt+]+1+a without wedging', async () => {
    // 3a. Late complete OSC 11/10/4 replies are stripped and reported statelessly
    const replies: OscReplyEvent[] = [];
    const swept = sweepPaletteReplies('hi\x1b]11;rgb:ffff/ffff/ffff\x1b\\there\x1b]10;rgb:0000/0000/0000\x07!', (r) => replies.push(r));
    expect(swept.passthrough).toBe('hithere!');
    expect(replies).toEqual([
      { kind: 'bg', hex: '#ffffff' },
      { kind: 'fg', hex: '#000000' },
    ]);

    // 3b. Truncated late OSC 11 NEVER buffers in `sweepPaletteReplies`
    const trunc = sweepPaletteReplies('\x1b]11;rgb:0000');
    expect(trunc.passthrough).toBe('\x1b]11;rgb:0000');
    expect(trunc.replies).toEqual([]);
    expect(sweepPaletteReplies('hello').passthrough).toBe('hello');
    expect(sweepPaletteReplies('\x1b').passthrough).toBe('\x1b');

    // 3c. Hardened `OscPaletteFilter`: `hasPendingState()` & `flushOnTimeout()` preserve trailing `\x1b` during `inOsc` and clear `pending.length > 2`
    const filter = new OscPaletteFilter();
    expect(filter.feed('\x1b]11;rgb:0000\x1b')).toBe('');
    expect(filter.hasPendingState()).toBe(true);
    expect(filter.flushOnTimeout()).toBe('\x1b');
    expect(filter.hasPendingState()).toBe(false);

    expect(filter.feed('\x1b]1')).toBe('');
    expect(filter.hasPendingState()).toBe(true);
    expect(filter.flushOnTimeout()).toBe('');
    expect(filter.hasPendingState()).toBe(false);
    expect(filter.feed('hello')).toBe('hello');

    // 3d. End-to-end in `runFullScreenTuiSession` (post-probe):
    // - late complete OSC 11 reply updates theme mode to light & strips payload
    // - truncated OSC 11 + Esc never swallows Esc
    // - rapid Alt+] + '1' + 'a' never wedges or discards '1'/'a'
    const dir = makeTmpDir('gv-r6-osc-');
    const sess = makeFakeSession('sess-r6-osc');
    const harness = makeHarnessClient({
      ...createInitialClientState(),
      connection: 'connected',
      cursor: 1,
      sessions: [sess],
      messagesBySession: { [sess.id]: [] },
    });
    const probedModes: Array<'light' | 'dark' | undefined> = [];
    let probeSub: ((chunk: string) => void) | null = null;
    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const cmds = createBuiltinSlashCommands();

    const loopPromise = runFullScreenTuiSession({
      client: harness.client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'auto',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: (_tid, probedMode) => {
        probedModes.push(probedMode);
        return resolveTuiTheme('plain');
      },
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 80, rows: 20 }),
      subscribeStdin: (listener) => {
        probeSub = listener;
        return () => { probeSub = null; };
      },
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    // Complete startup probe immediately by feeding all 18 replies (dark bg first)
    const initParts = ['\x1b]11;rgb:0000/0000/0000\x1b\\', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\'];
    for (let i = 0; i < 16; i += 1) {
      const h = i.toString(16).repeat(4);
      initParts.push(`\x1b]4;${i};rgb:${h}/${h}/${h}\x1b\\`);
    }
    probeSub!(initParts.join(''));
    await flushMicrotasks();
    expect(probedModes[probedModes.length - 1]).toBe('dark');

    // Late complete OSC 11 light background reply arrives post-probe -> applied immediately & stripped
    ctrl!.feedInput('\x1b]11;rgb:ffff/ffff/ffff\x1b\\');
    expect(probedModes[probedModes.length - 1]).toBe('light');

    // Rapid Alt+] + '1' + 'a' never wedges or discards characters
    ctrl!.feedInput('\x1b]');
    ctrl!.feedInput('1');
    ctrl!.feedInput('a');
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.join('\n'))).toContain('┃  1a');

    // Truncated late OSC 11 followed by Esc clears composer cleanly instead of swallowing Esc
    ctrl!.feedInput('\x1b]11;rgb:0000');
    ctrl!.feedInput('\x1b');
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.join('\n'))).not.toContain('┃  1a');

    // Subsequent typing after truncated OSC + Esc works immediately
    ctrl!.feedInput('hello');
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.join('\n'))).toContain('┃  hello');

    ctrl!.exit();
    await loopPromise;
  });

  test('`TerminalInputDecoder` preserves trailing `\\x1b` after control strings and times out incomplete CSI > 2 bytes cleanly', () => {
    const dec1 = new TerminalInputDecoder();
    expect(dec1.feed('\x1b]\x1b')).toEqual([]);
    expect(dec1.hasPendingEscape()).toBe(true);
    expect(dec1.flushEscape()).toEqual([
      { kind: 'key', name: ']', alt: true },
      { kind: 'key', name: 'escape' },
    ]);
    expect(dec1.hasPendingEscape()).toBe(false);

    const dec2 = new TerminalInputDecoder();
    expect(dec2.feed('\x1b]11;rgb:0000\x1b')).toEqual([]);
    expect(dec2.hasPendingEscape()).toBe(true);
    expect(dec2.flushEscape()).toEqual([{ kind: 'key', name: 'escape' }]);
    expect(dec2.hasPendingEscape()).toBe(false);

    const dec3 = new TerminalInputDecoder();
    expect(dec3.feed('\x1b[1;')).toEqual([]);
    expect(dec3.hasPendingEscape()).toBe(true);
    expect(dec3.flushEscape()).toEqual([]);
    expect(dec3.hasPendingEscape()).toBe(false);
    expect(dec3.feed('\x03')).toEqual([{ kind: 'key', name: 'c', ctrl: true }]);

    // Rapid Alt+] + '1' + 'a' decodes all three keys without wedging or discarding
    const dec4 = new TerminalInputDecoder();
    expect(dec4.feed('\x1b]')).toEqual([]);
    expect(dec4.feed('1')).toEqual([]);
    expect(dec4.feed('a')).toEqual([
      { kind: 'key', name: ']', alt: true },
      { kind: 'key', name: '1', char: '1' },
      { kind: 'key', name: 'a', char: 'a' },
    ]);
  });

  test('Pressing `Esc` with active selection (empty composer, idle session) repaints viewport and visibly clears selection highlight', async () => {
    const dir = makeTmpDir('gv-r6-sel-');
    const sess = makeFakeSession('sess-r6-sel');
    const harness = makeHarnessClient({
      ...createInitialClientState(),
      connection: 'connected',
      cursor: 1,
      sessions: [sess],
      messagesBySession: { [sess.id]: [] },
    });

    const writes: string[] = [];
    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const cmds = createBuiltinSlashCommands();

    const loopPromise = runFullScreenTuiSession({
      client: harness.client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: false,
      quiet: false,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('goodvibes-dark', {}),
      executeLine: async () => {},
      writeStdout: (ansi) => { writes.push(ansi); },
      getSize: () => ({ cols: 80, rows: 20 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    // Seed transcript content so keyboard selection has real transcript text to highlight
    harness.emitEvent({
      seq: 1,
      eventId: 'ev-sel-1',
      ts: Date.now(),
      sessionId: sess.id,
      event: {
        type: 'turn.completed',
        sessionId: sess.id,
        turnId: 't1',
        assistantMessageId: 'msg-sel-1',
        content: 'Selectable transcript line for Escape repaint test.',
      },
    });

    // Create a keyboard selection across the transcript with Shift+Up then Shift+Right (4 cells)
    ctrl!.feedInput('\x1b[1;2A\x1b[1;2C\x1b[1;2C\x1b[1;2C\x1b[1;2C');
    const selectedFrame = ctrl!.getLastFrame()!;
    const hasHighlightedCell = (frame: NonNullable<ReturnType<FullScreenTuiController['getLastFrame']>>): boolean => {
      for (let y = 0; y < frame.grid.height; y += 1) {
        for (let x = 0; x < frame.grid.width; x += 1) {
          if (frame.grid.getCell(x, y)?.bg === '#264f78') return true;
        }
      }
      return false;
    };
    expect(hasHighlightedCell(selectedFrame)).toBe(true);

    const writesBeforeEsc = writes.length;
    // Press Esc with empty composer & idle session -> MUST repaint and visibly clear the selection highlight
    ctrl!.feedInput('\x1b');
    expect(writes.length).toBeGreaterThan(writesBeforeEsc);
    const clearedFrame = ctrl!.getLastFrame()!;
    expect(hasHighlightedCell(clearedFrame)).toBe(false);

    ctrl!.exit();
    await loopPromise;
  });

  test('`stringToLine` strips 2-byte and nF ESC sequences (`\\x1bc`, `\\x1b7`, `\\x1b(B`) without leaking final bytes', () => {
    const extractText = (input: string): string => stringToLine(input).map((c) => c.char).join('');
    expect(extractText('\x1bcHello')).toBe('Hello');
    expect(extractText('\x1b7Hello')).toBe('Hello');
    expect(extractText('\x1b(BHello')).toBe('Hello');
    expect(extractText('A\x1b)0B\x1b8C')).toBe('ABC');
  });

  test('`mermaid.ts` `placeDisplayText` repairs orphan wide-glyph continuation cells and skips zero-width combining marks in narrow CJK sequenceDiagram', () => {
    const codeLines = [
      'sequenceDiagram',
      'participant A as 東京サーバー',
      'participant B as 大阪ノード',
      'participant C as 福岡\u0301テスト',
      'A->>B: 送信データ',
      'B-->>C: 応答\u0301完了',
    ];

    // Narrow width forces overlapping CJK participant header badges across adjacent columns
    const rendered = renderMermaidBlock(codeLines, 36);
    expect(rendered).not.toBeNull();
    const rowStrings = rendered!.map((line) => line.map((c) => c.char).join(''));
    // Row 0 is the `mermaid · sequence` header; row 1 is participants, row 2 is lifelines, row 3 is message label
    const headerRow = rowStrings[1]!;
    const lifelineRow = rowStrings[2]!;
    const msgRow = rowStrings[3]!;

    // Header and message rows must never exceed the diagram width and must preserve clean column alignment
    expect(getDisplayWidth(headerRow)).toBeLessThanOrEqual(36);
    expect(getDisplayWidth(msgRow)).toBeLessThanOrEqual(36);
    // Lifelines must stay at exact fixed columns (3 vertical bars for 3 participants)
    expect((lifelineRow.match(/│/g) ?? []).length).toBe(3);
    // Combining marks attach to their base cell cleanly without widening or corrupting column alignment
    expect(headerRow.trimEnd().endsWith(']')).toBe(true);
    // Direct proof of lead-cell overwrite (`w === 1` onto wide glyph `[ch, '']`) and zero-width combining mark attachment:
    const buf = new Array<string>(10).fill(' ');
    placeDisplayText(buf, 2, '東京'); // [2]='東', [3]='', [4]='京', [5]=''
    expect(buf).toEqual([' ', ' ', '東', '', '京', '', ' ', ' ', ' ', ' ']);
    // Overwrite lead cell col 4 ('京') with narrow 'X' + combining acute '\u0301': col 5 MUST be repaired from '' to ' '
    placeDisplayText(buf, 4, 'X\u0301');
    expect(buf).toEqual([' ', ' ', '東', '', 'X\u0301', ' ', ' ', ' ', ' ', ' ']);
    expect(getDisplayWidth(buf.join(''))).toBe(10);
  });

  test('Child subagent `turn.tool_result` replaces inline `data:image/` payloads with `[Image: ...]` placeholder instead of leaking raw base64', async () => {
    const dir = makeTmpDir('gv-r6-child-img-');
    const parentSess = makeFakeSession('sess-r6-parent', 'Parent');
    const childSess: SessionRecord = {
      ...makeFakeSession('sess-r6-child', 'Vision Worker'),
      parentSessionId: parentSess.id,
    };
    const harness = makeHarnessClient({
      ...createInitialClientState(),
      connection: 'connected',
      cursor: 1,
      sessions: [parentSess],
      messagesBySession: { [parentSess.id]: [] },
    });

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const cmds = createBuiltinSlashCommands();

    const loopPromise = runFullScreenTuiSession({
      client: harness.client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: parentSess,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 2,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 28 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    const fakeBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    // The parent's reply starts an agent
    harness.emitEvent({
      seq: 1,
      eventId: 'ev-parent-1',
      ts: Date.now(),
      sessionId: parentSess.id,
      event: { type: 'turn.started', sessionId: parentSess.id, turnId: 'pt-1', driverId: 'native', userMessageId: 'pu-1', assistantMessageId: 'pa-1' },
    });
    harness.emitEvent({
      seq: 1,
      eventId: 'ev-child-1',
      ts: Date.now(),
      sessionId: childSess.id,
      event: { type: 'session.created', session: childSess, agent: true },
    });

    // Child emits a tool_call and a tool_result carrying an inline data:image/png;base64 payload
    harness.emitEvent({
      seq: 2,
      eventId: 'ev-child-2',
      ts: Date.now(),
      sessionId: childSess.id,
      event: {
        type: 'turn.tool_call',
        sessionId: childSess.id,
        turnId: 'ct-1',
        tool: {
          callId: 'child-shot-1',
          toolName: 'browser_screenshot',
          label: 'capture homepage',
          status: 'running',
          startedAt: Date.now(),
        },
      },
    });
    harness.emitEvent({
      seq: 3,
      eventId: 'ev-child-3',
      ts: Date.now(),
      sessionId: childSess.id,
      event: {
        type: 'turn.tool_result',
        sessionId: childSess.id,
        turnId: 'ct-1',
        callId: 'child-shot-1',
        status: 'done',
        detail: `Captured screenshot: data:image/png;base64,${fakeBase64}`,
        finishedAt: Date.now() + 12,
      },
    });

    // Focus Work Tree (Alt+Up) and unfold the child bead (Enter) to inspect its body lines directly in the rendered frame
    ctrl!.feedInput('\x1b[1;3A'); // Alt+Up enters Work Tree focus
    ctrl!.feedInput('\r'); // Enter toggles fold on the focused child bead

    const renderedFrame = stripAnsi(ctrl!.getLastFrame()!.rows.join('\n'));
    const historyJoined = ctrl!.getLastFrame()!.historyLines.map((line) => line.map((c) => c.char).join('')).join('\n');
    expect(historyJoined).toContain('[Image: capture homepage]');
    expect(historyJoined).not.toContain('iVBORw0KGgo');
    expect(historyJoined).not.toContain('data:image/png;base64');
    expect(renderedFrame).not.toContain('iVBORw0KGgo');

    ctrl!.exit();
    await loopPromise;
  });
});
