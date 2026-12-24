import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { startDaemon, type RunningDaemon } from '@goodvibes/daemon';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { followEvent } from './test-live-state.ts';
import { ComposerBuffer } from './tui/composer.ts';
import { buildScreenFrame, TerminalInputDecoder, type TerminalEvent } from './tui/compositor.ts';
import { renderMermaidBlock } from './tui/mermaid.ts';
import { buildSurfaceModalLayer } from './tui/modals.ts';
import { OscPaletteFilter, probeTerminalPalette } from './tui/palette-probe.ts';
import { renderMarkdownAnsi } from './tui/renderer.ts';
import { copyToClipboard } from './tui/selection-clipboard.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { stripAnsi } from './tui/width.ts';
import { paintWorkTree, WorkTreeFocusController, type LaneEvent } from './tui/work-tree.ts';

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

function makeFakeSession(id = 'sess-r5'): SessionRecord {
  return {
    id,
    projectId: 'proj-r5',
    title: 'R5 Session',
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

function fullPaletteReplies(): string {
  const parts = [
    '\x1b]11;rgb:1111/2222/3333\x1b\\',
    '\x1b]10;rgb:eeee/dddd/cccc\x1b\\',
  ];
  for (let i = 0; i < 16; i += 1) {
    const hex = i.toString(16).repeat(4);
    parts.push(`\x1b]4;${i};rgb:${hex}/${hex}/${hex}\x1b\\`);
  }
  return parts.join('');
}

describe('keybindings and composer', () => {
  test('Alt+]/Alt+Shift+P/Alt+Shift+X/Alt+_/Alt+^/Alt+[/Alt+Shift+O & unterminated OSC/DCS/APC never lock up keyboard while chunked replies still consume cleanly', () => {
    // 1a. OscPaletteFilter recognizes bare Alt+] (`\x1b]`) as pending escape and releases it on timeout
    const oscFilter = new OscPaletteFilter();
    expect(oscFilter.feed('\x1b]')).toBe('');
    expect(oscFilter.hasPendingEscape()).toBe(true);
    expect(oscFilter.flushOnTimeout()).toBe('\x1b]');
    expect(oscFilter.hasPendingEscape()).toBe(false);

    // 1b. OscPaletteFilter aborts unterminated OSC 11 immediately on Ctrl+C (`\x03`) without swallowing it
    expect(oscFilter.feed('\x1b]11;rgb:0000\x03')).toBe('\x03');

    // 1c. TerminalInputDecoder disambiguates all bare 2-byte ambiguous Alt prefixes via hasPendingEscape/flushEscape
    const cases: Array<{ readonly raw: string; readonly expected: TerminalEvent }> = [
      { raw: '\x1b]', expected: { kind: 'key', name: ']', alt: true } },
      { raw: '\x1bP', expected: { kind: 'key', name: 'p', alt: true, shift: true } },
      { raw: '\x1bX', expected: { kind: 'key', name: 'x', alt: true, shift: true } },
      { raw: '\x1b_', expected: { kind: 'key', name: '_', alt: true } },
      { raw: '\x1b^', expected: { kind: 'key', name: '^', alt: true } },
      { raw: '\x1b[', expected: { kind: 'key', name: '[', alt: true } },
      { raw: '\x1bO', expected: { kind: 'key', name: 'o', alt: true, shift: true } },
    ];
    for (const tc of cases) {
      const dec = new TerminalInputDecoder();
      expect(dec.feed(tc.raw)).toEqual([]);
      expect(dec.hasPendingEscape()).toBe(true);
      expect(dec.flushEscape()).toEqual([tc.expected]);
      expect(dec.hasPendingEscape()).toBe(false);
      // Subsequent normal typing is never locked up
      expect(dec.feed('a')).toEqual([{ kind: 'key', name: 'a', char: 'a' }]);
    }

    // 1d. Bare Alt+Shift+P followed immediately by Ctrl+C or Up emits Alt+Shift+P FIRST, then Ctrl+C / Up
    const decCombo = new TerminalInputDecoder();
    expect(decCombo.feed('\x1bP\x03')).toEqual([
      { kind: 'key', name: 'p', alt: true, shift: true },
      { kind: 'key', name: 'c', ctrl: true },
    ]);
    expect(decCombo.feed('\x1bP\x1b[A')).toEqual([
      { kind: 'key', name: 'p', alt: true, shift: true },
      { kind: 'key', name: 'up' },
    ]);

    // 1e. Unterminated OSC/DCS/APC followed by Ctrl+C / Ctrl+D / ESC-CSI aborts cleanly and NEVER swallows Ctrl+C/Ctrl+D
    const decAbort = new TerminalInputDecoder();
    expect(decAbort.feed('\x1b]11;rgb:0000\x03')).toEqual([{ kind: 'key', name: 'c', ctrl: true }]);
    expect(decAbort.feed('\x1bP>|kitty')).toEqual([]);
    expect(decAbort.hasPendingEscape()).toBe(true);
    expect(decAbort.feed('\x04')).toEqual([{ kind: 'key', name: 'd', ctrl: true }]);
    expect(decAbort.feed('\x1b_Gi=1;OK\x1b[B')).toEqual([{ kind: 'key', name: 'down' }]);

    // 1f. Stale unterminated control string (> 2 bytes) is discarded on flushEscape so keyboard unlocks
    const decStale = new TerminalInputDecoder();
    expect(decStale.feed('\x1b]11;rgb:0000')).toEqual([]);
    expect(decStale.hasPendingEscape()).toBe(true);
    expect(decStale.flushEscape()).toEqual([]);
    expect(decStale.hasPendingEscape()).toBe(false);
    expect(decStale.feed('z')).toEqual([{ kind: 'key', name: 'z', char: 'z' }]);

    // 1g. Chunked valid OSC / DCS / APC replies (including ST `\x1b\\` split across chunks) still consume cleanly
    const decChunked = new TerminalInputDecoder();
    expect(decChunked.feed('\x1b]11;rgb:ffff/ffff/ffff\x1b')).toEqual([]);
    expect(decChunked.feed('\\ok')).toEqual([
      { kind: 'key', name: 'o', char: 'o' },
      { kind: 'key', name: 'k', char: 'k' },
    ]);
    expect(decChunked.feed('\x1bP>|term\x1b')).toEqual([]);
    expect(decChunked.feed('\\x')).toEqual([{ kind: 'key', name: 'x', char: 'x' }]);
    expect(decChunked.feed('\x1b_Gi=1;OK\x1b')).toEqual([]);
    expect(decChunked.feed('\\y')).toEqual([{ kind: 'key', name: 'y', char: 'y' }]);
  });

  test('Live daemon autonomyLevel (high vs medium) is never dropped or shadowed in full-screen TUI or GoodVibesClient', async () => {
    const dir = makeTmpDir('gv-r5-auto-');
    const session = makeFakeSession('sess-auto-live');
    const session2 = makeFakeSession('sess-auto-2');

    // 2a. Full-screen TUI reflects client.getState().autonomyLevel = 'high' directly, updates live on settings.updated, and clears override on setSessionId
    const harness = makeHarnessClient(
      {
        ...createInitialClientState(),
        connection: 'connected',
        cursor: 1,
        permissionMode: 'jev-decides',
        autonomyLevel: 'high',
        sessions: [session, session2],
        messagesBySession: { [session.id]: [], [session2.id]: [] },
      },
      async (method, params) => {
        if (method === 'autonomy.get') return {};
        if (method === 'autonomy.set') {
          const lvl = (params as { level?: string })?.level;
          if (lvl === 'max') {
            harness.updateState({ permissionMode: 'just-vibes', autonomyLevel: 'max' });
          } else if (lvl === 'high') {
            harness.updateState({ permissionMode: 'jev-decides', autonomyLevel: 'high' });
          }
        }
        return { ok: true };
      },
    );

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const cmds = createBuiltinSlashCommands();
    let switchSessionFn: ((id: string) => void) | undefined;

    const loopPromise = runFullScreenTuiSession({
      client: harness.client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: session,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 4,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async (line, io) => {
        switchSessionFn = io.setSessionId;
        if (line === '/switch') io.setSessionId(session2.id);
      },
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    // Initial render reflects daemon autonomyLevel = 'high' (NOT lossy 'medium') on bottom status bar
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.at(-1) ?? '').toLowerCase()).toContain('high');

    // User locally cycles high -> max via Shift+Tab, setting explicitAutonomyOverride
    ctrl!.feedInput('\x1b[Z');
    await Promise.resolve();
    await Promise.resolve();
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.at(-1) ?? '').toLowerCase()).toContain('max');

    // Another client updates daemon back to medium (same permissionMode: 'jev-decides') via settings.updated
    harness.updateState({ permissionMode: 'jev-decides', autonomyLevel: 'medium' });
    harness.emitEvent({
      seq: 10,
      eventId: 'ev-10',
      ts: Date.now(),
      event: {
        type: 'settings.updated',
        permissionMode: 'jev-decides',
        defaultDriver: 'native',
        providerDrivers: {},
        autonomyLevel: 'medium',
      },
    });
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.at(-1) ?? '').toLowerCase()).toContain('medium');

    // Locally cycle medium -> high (sets explicitAutonomyOverride = 'high' on same permissionMode: 'jev-decides')
    ctrl!.feedInput('\x1b[Z');
    await Promise.resolve();
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.at(-1) ?? '').toLowerCase()).toContain('high');

    // Cross-client settings.updated back to medium (STILL permissionMode: 'jev-decides') MUST clear explicitAutonomyOverride
    harness.updateState({ permissionMode: 'jev-decides', autonomyLevel: 'medium' });
    harness.emitEvent({
      seq: 11,
      eventId: 'ev-11',
      ts: Date.now(),
      event: {
        type: 'settings.updated',
        permissionMode: 'jev-decides',
        defaultDriver: 'native',
        providerDrivers: {},
        autonomyLevel: 'medium',
      },
    });
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.at(-1) ?? '').toLowerCase()).toContain('medium');

    // Another client switches daemon to high (same permissionMode: 'jev-decides')
    harness.updateState({ permissionMode: 'jev-decides', autonomyLevel: 'high' });
    harness.emitEvent({
      seq: 12,
      eventId: 'ev-12',
      ts: Date.now(),
      event: {
        type: 'settings.updated',
        permissionMode: 'jev-decides',
        defaultDriver: 'native',
        providerDrivers: {},
        autonomyLevel: 'high',
      },
    });
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.at(-1) ?? '').toLowerCase()).toContain('high');

    // Switching sessions clears any local autonomy override and tracks live daemon state
    ctrl!.feedInput('/switch\r');
    await Promise.resolve();
    await Promise.resolve();
    expect(switchSessionFn).toBeDefined();
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.at(-1) ?? '').toLowerCase()).toContain('high');

    ctrl!.exit();
    await loopPromise;

    // 2b. Real daemon + GoodVibesClient round-trip: cross-client autonomy.set medium <-> high updates client.getState().autonomyLevel live
    const daemonDir = makeTmpDir('gv-r5-daemon-');
    const daemon = await startDaemon({ dataDir: daemonDir, port: 0 });
    daemons.push(daemon);
    const wsClient = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    await wsClient.connect();
    try {
      await wsClient.call('autonomy.set', { level: 'high' });
      expect(wsClient.getState().autonomyLevel).toBe('high');
      expect(wsClient.getState().permissionMode).toBe('jev-decides');

      await wsClient.call('autonomy.set', { level: 'medium' });
      expect(wsClient.getState().autonomyLevel).toBe('medium');
      expect(wsClient.getState().permissionMode).toBe('jev-decides');
    } finally {
      wsClient.disconnect();
    }
  });

  test('ComposerBuffer strips ANSI in setValue/insert/insertPaste so cursor never desyncs from rendered grid, and @file completion sanitizes escapes', async () => {
    // 3a. ComposerBuffer.setValue & insert strip SGR/OSC 8 and keep cursorCol synchronized with display columns
    const buf = new ComposerBuffer();
    buf.setValue('hi \x1b[31mred\x1b[0m \x1b]8;;https://evil.example\x07link\x1b]8;;\x07');
    expect(buf.getDisplayText()).toBe('hi red link');
    expect(buf.getCursor()).toBe(11);
    const wrapped1 = buf.renderWrappedLines(40);
    expect(wrapped1.lines).toEqual(['hi red link']);
    expect(wrapped1.cursorCol).toBe(11);

    buf.insert(' \x1b[1;32mbold\x1b[0m');
    expect(buf.getDisplayText()).toBe('hi red link bold');
    expect(buf.getCursor()).toBe(16);
    expect(buf.renderWrappedLines(40).cursorCol).toBe(16);

    buf.insertPaste('\x1b[33mpasted\x1b[0m');
    expect(buf.getDisplayText()).toBe('hi red link boldpasted');

    // Frame render agrees on exact cursor column
    const dir = makeTmpDir('gv-r5-comp-');
    const frame = buildScreenFrame(60, 14, {
      header: { driverId: 'native', permissionMode: 'jev-decides', activeFleetCount: 0, pendingApprovals: 0, queuedCount: 0, turnRunning: false },
      splash: { workingDir: dir, model: 'auto', provider: 'native', toolCount: 1, version: '4.0.0-test', noColor: false },
      transcriptLines: [],
      composer: buf,
      queued: [],
      fleetPaneOpen: false,
      fleetNodes: [],
      theme: resolveTuiTheme('goodvibes-dark'),
      noColor: false,
    }, 0);
    const composerRow = frame.rows.find((r) => stripAnsi(r).includes(buf.getDisplayText())) ?? '';
    const plainComposerRow = stripAnsi(composerRow);
    const expectedEndCol = plainComposerRow.indexOf(buf.getDisplayText()) + buf.getDisplayText().length;
    expect(frame.cursor.col).toBe(1 + expectedEndCol); // 1-based terminal column

    // 3b. @file Tab completion sanitizes ANSI escape sequences inside filenames for both single-match and multi-match status
    writeFileSync(join(dir, 'zfile-\x1b[31mred\x1b[0m.txt'), 'ok', 'utf8');
    const session = makeFakeSession('sess-atfile');
    const harness = makeHarnessClient({
      ...createInitialClientState(),
      connection: 'connected',
      cursor: 1,
      sessions: [session],
      messagesBySession: { [session.id]: [] },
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
      initialSession: session,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 80, rows: 20 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    ctrl!.feedInput('@zfile\t');
    const frameText = ctrl!.getLastFrame()!.rows.join('\n');
    expect(frameText).toContain('@zfile-red.txt');
    expect(frameText).not.toContain('\x1b[31m');

    // Add a second matching file with ANSI to verify multi-match transient status strips ANSI too
    writeFileSync(join(dir, 'zfile-\x1b[32mgreen\x1b[0m.txt'), 'ok', 'utf8');
    ctrl!.feedInput('\x15@zfile\t');
    const statusText = ctrl!.getLastFrame()!.rows.join('\n');
    expect(statusText).toContain('Matches:');
    expect(statusText).not.toContain('\x1b[32m');
    expect(statusText).not.toContain('\x1b[31m');

    ctrl!.exit();
    await loopPromise;
  });

  test('pruneTranscriptOverflow trims single oversized markdown blocks and materializes partially-pruned markdown blocks across rebuilds', async () => {
    const dir = makeTmpDir('gv-r5-prune-');
    const session = makeFakeSession('sess-prune');
    // Create ONE single oversized assistant markdown message (> 10,000 lines)
    const hugeMarkdown = Array.from({ length: 10_350 }, (_, i) => `md-row-${i}`).join('\n');
    const harness = makeHarnessClient({
      ...createInitialClientState(),
      connection: 'connected',
      cursor: 1,
      sessions: [session],
      messagesBySession: {
        [session.id]: [
          {
            id: 'm-huge',
            sessionId: session.id,
            role: 'assistant',
            content: hugeMarkdown,
            deliveryState: 'sent',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      },
    });

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const cmds = createBuiltinSlashCommands();
    let setThemeFn: ((id: string) => void) | undefined;

    const loopPromise = runFullScreenTuiSession({
      client: harness.client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: session,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async (_line, io) => {
        setThemeFn = io.setThemeId;
        io.setThemeId('goodvibes-dark');
      },
      writeStdout: () => {},
      getSize: () => ({ cols: 80, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    const beforeRebuild = ctrl!.getLastFrame()!;
    expect(beforeRebuild.historyLines.length).toBeLessThanOrEqual(10_000);
    const beforeText = beforeRebuild.historyLines.map((row) => row.map((c) => c.char).join('')).join('\n');
    expect(beforeText).not.toContain('md-row-0\n');
    expect(beforeText).toContain('md-row-10349');

    // Trigger rebuildTranscriptLines() via setThemeId: pruned block must stay materialized 1:1 (never resurrect pruned lines)
    ctrl!.feedInput('/theme-rebuild\r');
    await Promise.resolve();
    await Promise.resolve();
    expect(setThemeFn).toBeDefined();

    const afterRebuild = ctrl!.getLastFrame()!;
    expect(afterRebuild.historyLines.length).toBeLessThanOrEqual(10_000);
    const afterText = afterRebuild.historyLines.map((row) => row.map((c) => c.char).join('')).join('\n');
    expect(afterText).not.toContain('md-row-0\n');
    expect(afterText).toContain('md-row-10349');

    ctrl!.exit();
    await loopPromise;
  });

  test('mermaid.ts preserves reverse/bidirectional adjacent edges in LR/RL and back-edges from final node in TD/BT with per-node links', () => {
    const lineText = (lines: ReturnType<typeof renderMermaidBlock>): string =>
      (lines ?? []).map((r) => r.map((c) => c.char).join('').trimEnd()).join('\n');

    // 5a. LR bidirectional adjacent A --> B and B --> A
    const lrBidi = renderMermaidBlock([
      'flowchart LR',
      'A[Alpha] --> B[Beta]',
      'B --> A',
      'click A "https://alpha.example"',
      'click B "https://beta.example"',
    ], 80);
    expect(lrBidi).not.toBeNull();
    const lrText = lineText(lrBidi);
    expect(lrText).toContain('[Alpha] ──▶ [Beta]');
    expect(lrText).toContain('Beta ──▶ Alpha');

    // 5b. LR reverse-only adjacent edge (A declared first, edge B --> A)
    const lrRev = renderMermaidBlock([
      'flowchart LR',
      'A[Alpha]',
      'B[Beta] --> A',
    ], 80);
    expect(lineText(lrRev)).toContain('[Alpha] ◀── [Beta]');

    // 5c. RL bidirectional adjacent A --> B and B --> A
    const rlBidi = renderMermaidBlock([
      'flowchart RL',
      'A[Alpha] --> B[Beta]',
      'B --> A',
    ], 80);
    const rlText = lineText(rlBidi);
    expect(rlText).toContain('[Beta] ──▶ [Alpha]');
    expect(rlText).toContain('Alpha ──▶ Beta');

    // 5d. TD back-edge from final node B --> A with click links
    const tdBack = renderMermaidBlock([
      'flowchart TD',
      'A[Alpha] --> B[Beta]',
      'B -->|retry| A',
      'click A "https://alpha.example"',
      'click B "https://beta.example"',
    ], 80);
    expect(tdBack).not.toBeNull();
    const tdText = lineText(tdBack);
    expect(tdText).toContain('Beta ──▶ (retry) Alpha');
    // Verify per-node link ownership on the back-edge row
    const backRow = tdBack!.find((row) => row.map((c) => c.char).join('').includes('Beta ──▶ (retry) Alpha'));
    expect(backRow).toBeDefined();
    const rowLinks = new Set(backRow!.map((c) => c.link).filter(Boolean));
    expect(rowLinks.has('https://beta.example')).toBe(true);
    expect(rowLinks.has('https://alpha.example')).toBe(true);

    // 5e. BT back-edge from final node
    const btBack = renderMermaidBlock([
      'flowchart BT',
      'A[Alpha] --> B[Beta]',
      'B -->|loop| A',
    ], 80);
    expect(lineText(btBack)).toContain('Beta ──▶ (loop) Alpha');
  });

  test('renderer.ts hexToFgAnsi preserves ANSI-256 foreground colors (e.g. mermaid header & link footer)', () => {
    const md = [
      '```mermaid',
      'flowchart LR',
      'A --> B',
      'click A "https://example.com"',
      '```',
    ].join('\n');
    const rendered = renderMarkdownAnsi(md, resolveTuiTheme('goodvibes-dark', { COLORTERM: 'truecolor' }), 80);
    // `mermaid.ts` paints `mermaid · flowchart` and link footer with ANSI-256 color 44 (`\x1b[38;5;44m`)
    expect(rendered).toContain('\x1b[38;5;44m');
    expect(stripAnsi(rendered)).toContain('mermaid · flowchart');
  });

  test('work-tree.ts turns initialized with folded: true can be unfolded via Enter, Right, and setFolded(id, false), and re-folded', () => {
    const events: LaneEvent[] = [
      { kind: 'head', id: 'turn-init-folded', label: 'Initial Folded Turn', folded: true },
      { kind: 'bead', id: 'bead-child', lane: 'spine', tool: 'read', arg: 'src/index.ts', status: 'ok' },
    ];
    const focus = new WorkTreeFocusController();

    // Initially folded: child bead is hidden, header block marks folded: true
    const painted0 = paintWorkTree({
      events,
      width: 72,
      foldedIds: focus.getFoldedIds(),
      unfoldedIds: focus.getUnfoldedIds(),
    });
    const text0 = painted0.lines.map((l) => l.map((c) => c.char).join('')).join('\n');
    expect(text0).toContain('Initial Folded Turn');
    expect(text0).not.toContain('src/index.ts');
    expect(painted0.blocks.find((b) => b.id === 'turn-init-folded')?.folded).toBe(true);

    // Focus the turn and press Enter -> unfolds!
    focus.enterFocus(painted0.blocks);
    focus.handleKey({ name: 'return' }, painted0.blocks);
    expect(focus.getUnfoldedIds().has('turn-init-folded')).toBe(true);
    const painted1 = paintWorkTree({
      events,
      width: 72,
      foldedIds: focus.getFoldedIds(),
      unfoldedIds: focus.getUnfoldedIds(),
      focusedId: focus.getFocusedId(),
    });
    const text1 = painted1.lines.map((l) => l.map((c) => c.char).join('')).join('\n');
    expect(text1).toContain('src/index.ts');
    expect(painted1.blocks.find((b) => b.id === 'turn-init-folded')?.folded).toBeUndefined();

    // Press Left -> re-folds!
    focus.handleKey({ name: 'left' }, painted1.blocks);
    expect(focus.getFoldedIds().has('turn-init-folded')).toBe(true);
    expect(focus.getUnfoldedIds().has('turn-init-folded')).toBe(false);
    const painted2 = paintWorkTree({
      events,
      width: 72,
      foldedIds: focus.getFoldedIds(),
      unfoldedIds: focus.getUnfoldedIds(),
      focusedId: focus.getFocusedId(),
    });
    expect(painted2.lines.map((l) => l.map((c) => c.char).join('')).join('\n')).not.toContain('src/index.ts');

    // Press Right -> unfolds again!
    focus.handleKey({ name: 'right' }, painted2.blocks);
    const painted3 = paintWorkTree({
      events,
      width: 72,
      foldedIds: focus.getFoldedIds(),
      unfoldedIds: focus.getUnfoldedIds(),
      focusedId: focus.getFocusedId(),
    });
    expect(painted3.lines.map((l) => l.map((c) => c.char).join('')).join('\n')).toContain('src/index.ts');

    // Programmatic setFolded(id, false) from fresh controller also unfolds
    const focus2 = new WorkTreeFocusController();
    focus2.setFolded('turn-init-folded', false);
    const painted4 = paintWorkTree({
      events,
      width: 72,
      foldedIds: focus2.getFoldedIds(),
      unfoldedIds: focus2.getUnfoldedIds(),
    });
    expect(painted4.lines.map((l) => l.map((c) => c.char).join('')).join('\n')).toContain('src/index.ts');
  });

  test('buildSurfaceModalLayer title budget never overflows narrow viewports (cols < 24)', () => {
    for (const cols of [22, 18, 16, 12]) {
      const layer = buildSurfaceModalLayer({
        title: 'Very Long Workspace Modal Title',
        subtitle: 'Extra Subtitle',
        bodyLines: ['Item 1', 'Item 2'],
        cols,
        rows: 14,
      });
      for (const row of layer.lines) {
        expect(row.length).toBeLessThanOrEqual(cols);
      }
      // Title row (index 2 in surface-kit: row 0 = gradient cap, row 1 = top padding, row 2 = title + esc keycap)
      const titleRowText = layer.lines[2]!.map((c) => c.char).join('');
      expect(titleRowText.length).toBeLessThanOrEqual(cols);
      const trimmedRight = titleRowText.trimEnd();
      if (cols <= 18) {
        // When `esc` cannot fit alongside title, it is omitted rather than half-clipped (`es` / `e`)
        expect(trimmedRight.endsWith('es')).toBe(false);
      } else {
        // Rightmost padding spaces stay intact; `esc` keycap ends cleanly inside `innerWidth`
        expect(trimmedRight.endsWith('esc')).toBe(true);
      }
    }
  });

  test('turn.cancelled and turn.failed flush unflushed partial mdStream text before resetting', async () => {
    const dir = makeTmpDir('gv-r5-flush-');
    const session = makeFakeSession('sess-flush');
    const harness = makeHarnessClient({
      ...createInitialClientState(),
      connection: 'connected',
      cursor: 1,
      sessions: [session],
      messagesBySession: { [session.id]: [] },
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
      initialSession: session,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 80, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    // Stream partial text WITHOUT trailing newline, then emit turn.cancelled
    harness.emitEvent({
      seq: 1,
      eventId: 'ev-1',
      ts: Date.now(),
      sessionId: session.id,
      event: {
        type: 'turn.started',
        driverId: 'native',
        sessionId: session.id,
        turnId: 't-cancel',
        userMessageId: 'u-1',
        assistantMessageId: 'a-1',
      },
    });
    harness.emitEvent({
      seq: 2,
      eventId: 'ev-2',
      ts: Date.now(),
      sessionId: session.id,
      event: {
        type: 'turn.delta',
        sessionId: session.id,
        turnId: 't-cancel',
        assistantMessageId: 'a-1',
        delta: 'Partial before cancel',
      },
    });
    harness.emitEvent({
      seq: 3,
      eventId: 'ev-3',
      ts: Date.now(),
      sessionId: session.id,
      event: {
        type: 'turn.cancelled',
        sessionId: session.id,
        turnId: 't-cancel',
        assistantMessageId: 'a-1',
        partialContent: 'Partial before cancel',
      },
    });

    const cancelText = ctrl!.getLastFrame()!.historyLines.map((r) => r.map((c) => c.char).join('')).join('\n');
    expect(cancelText).toContain('Partial before cancel');
    expect(cancelText).toContain('[Turn cancelled]');
    expect(cancelText.indexOf('Partial before cancel')).toBeLessThan(cancelText.indexOf('[Turn cancelled]'));

    // Stream partial text WITHOUT trailing newline, then emit turn.failed
    harness.emitEvent({
      seq: 4,
      eventId: 'ev-4',
      ts: Date.now(),
      sessionId: session.id,
      event: {
        type: 'turn.started',
        driverId: 'native',
        sessionId: session.id,
        turnId: 't-fail',
        userMessageId: 'u-2',
        assistantMessageId: 'a-2',
      },
    });
    harness.emitEvent({
      seq: 5,
      eventId: 'ev-5',
      ts: Date.now(),
      sessionId: session.id,
      event: {
        type: 'turn.delta',
        sessionId: session.id,
        turnId: 't-fail',
        assistantMessageId: 'a-2',
        delta: 'Partial before boom',
      },
    });
    harness.emitEvent({
      seq: 6,
      eventId: 'ev-6',
      ts: Date.now(),
      sessionId: session.id,
      event: {
        type: 'turn.failed',
        sessionId: session.id,
        turnId: 't-fail',
        assistantMessageId: 'a-2',
        error: 'upstream reset',
      },
    });

    const failText = ctrl!.getLastFrame()!.historyLines.map((r) => r.map((c) => c.char).join('')).join('\n');
    expect(failText).toContain('Partial before boom');
    expect(failText).toContain('✕ upstream reset');
    expect(failText.indexOf('Partial before boom')).toBeLessThan(failText.indexOf('✕ upstream reset'));

    ctrl!.exit();
    await loopPromise;
  });

  test('copyToClipboard spawns the resolved binary path from which() rather than bare argv[0]', async () => {
    const dir = makeTmpDir('gv-r5-clip-');
    const outFile = join(dir, 'captured.txt');
    const fakeClipBin = join(dir, 'fake-wl-copy.sh');
    writeFileSync(fakeClipBin, `#!/bin/sh\ncat > "${outFile}"\n`, 'utf8');
    chmodSync(fakeClipBin, 0o755);

    const oscOut: string[] = [];
    const outcome = await copyToClipboard('exact-clipboard-payload', {
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      whichImpl: (bin) => (bin === 'wl-copy' ? fakeClipBin : null),
      cwd: dir,
      writeTerminal: (s) => { oscOut.push(s); },
    });

    expect(outcome).toBe('copied');
    expect(oscOut).toEqual([]);
    expect(readFileSync(outFile, 'utf8')).toBe('exact-clipboard-payload');
  });

  test('probeTerminalPalette unsubscribes and avoids timer/write leaks when subscribeInput fires synchronously', async () => {
    let unsubCalls = 0;
    let writeCalls = 0;
    const replies = fullPaletteReplies();

    const palette = await probeTerminalPalette({
      write: () => { writeCalls += 1; },
      subscribeInput: (listener) => {
        // Synchronously deliver all 18 replies before returning unsubscribe!
        listener(replies);
        return () => { unsubCalls += 1; };
      },
      timeoutMs: 60_000,
    });

    expect(unsubCalls).toBe(1);
    expect(writeCalls).toBe(0);
    expect(palette.background).toBe('#112233');
    expect(palette.foreground).toBe('#eeddcc');
    expect(palette.ansi[0]).toBe('#000000');
    expect(palette.ansi[15]).toBe('#ffffff');
  });
});
