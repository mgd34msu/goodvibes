import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from '../commands.ts';
import { DiffEngine, stringToLine, TerminalBuffer, type SurfaceLayer } from './cell-grid.ts';
import { ComposerBuffer, openExternalEditor } from './composer.ts';
import { buildScreenFrame, TerminalInputDecoder } from './compositor.ts';
import { wordBoundaryBack, wordBoundaryForward } from './keybindings.ts';
import { placeDisplayText } from './sequence-diagram.ts';
import {
  buildAutonomyModal,
  buildMcpWorkspaceModal,
  buildProvidersModal,
  buildSettingsModal,
  buildShortcutsHelpModal,
  filterProviderModalEntries,
  measureShortcutsModalScroll,
  type ProviderModalEntry,
  type SettingsModalEntry,
} from './modals.ts';
import { isRowGroup } from './row-group.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './session-loop.ts';
import { SurfaceCanvas, wrapLines } from './surface-kit.ts';
import { roleLinesToCells } from './syntax-highlighter.ts';
import { DEFAULT_DARK_TOKENS, resolveTuiTheme } from './themes.ts';
import { createInitialTuiState, hydrateSessionTranscript } from './tui-state.ts';
import { graphemeDisplayWidth } from './width.ts';

function layerText(layer: SurfaceLayer): string {
  return layer.lines.map((row) => row.map((c) => c.char).join('')).join('\n');
}

function frameGridText(frame: ReturnType<FullScreenTuiController['getLastFrame']>): string {
  if (!frame) return '';
  return frame.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n');
}

function makeFakeSession(id: string, title: string): SessionRecord {
  return {
    id,
    projectId: 'proj-1',
    title,
    driverId: 'native',
    model: 'openai/gpt-5',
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
  readonly emitEvent: (env: EventEnvelope) => void;
  readonly calls: Array<{ readonly method: string; readonly params: unknown }>;
} {
  const state: ClientRuntimeState = { ...initialState };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<() => void>();
  const calls: Array<{ readonly method: string; readonly params: unknown }> = [];

  const client = {
    getState: () => state,
    serviceNow: () => Date.now(),
    openDrivers: async () => {},
    subscribeEvents: (fn: (env: EventEnvelope) => void) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
    subscribeState: (fn: () => void) => {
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
    emitEvent: (env: EventEnvelope) => {
      for (const fn of eventListeners) fn(env);
    },
    calls,
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('TUI modal, input, and rendering regressions (H2, H3, M4-M11, L4-L10)', () => {
  test('H2 (TUI): plugin providers omitting displayName filter, render, and open /providers without TypeError', async () => {
    const pluginEntry = {
      id: 'acme-llm',
      displayName: undefined as unknown as string,
      configured: true,
      defaultModels: ['acme-llm/v1'],
    } as ProviderModalEntry;

    const filtered = filterProviderModalEntries([pluginEntry], 'acme', 'all');
    expect(filtered.length).toBe(1);
    const layer = buildProvidersModal({
      providers: [pluginEntry],
      query: 'acme',
      filter: 'all',
      selectedIndex: 0,
      mode: 'browse',
      keyDraft: '',
      cols: 100,
      rows: 28,
    });
    expect(layerText(layer)).toContain('acme-llm');

    // End-to-end inside runFullScreenTuiSession with RPC omitting displayName
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-h2-'));
    try {
      const sess = makeFakeSession('sess-h2', 'H2');
      const harness = makeHarnessClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          sessions: [sess],
          messagesBySession: { [sess.id]: [] },
        },
        async (method) => {
          if (method === 'providers.list') {
            return {
              providers: [
                {
                  id: 'plugin-prov',
                  name: 'Plugin Prov (plugin:demo)',
                  configured: true,
                  defaultModels: ['plugin-prov/m1'],
                },
              ],
            };
          }
          if (method === 'models.catalog') return { models: [] };
          if (method === 'drivers.status') return { drivers: [] };
          return {};
        },
      );
      const cmds = createBuiltinSlashCommands();
      let ctrl: FullScreenTuiController | undefined;
      let ready!: () => void;
      const readyP = new Promise<void>((r) => { ready = r; });
      const loopP = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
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
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        getSize: () => ({ cols: 100, rows: 30 }),
        onReadyController: (c) => { ctrl = c; ready(); },
      });
      await readyP;
      await ctrl!.openWorkspaceModal('providers', { initialQuery: 'plugin' });
      await flushMicrotasks();
      expect(frameGridText(ctrl!.getLastFrame())).toContain('Plugin Prov (plugin:demo)');
      ctrl!.exit();
      await loopP;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('H3: session switch closes open session-scoped modals and invalidates in-flight loads so exposure.clear never mutates wrong session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-h3-'));
    try {
      const sessA = makeFakeSession('sess-a', 'Session A');
      const sessB = makeFakeSession('sess-b', 'Session B');
      let resolveDelayedExposure!: (v: unknown) => void;
      let delayExposure = false;

      const harness = makeHarnessClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          sessions: [sessA, sessB],
          messagesBySession: { [sessA.id]: [], [sessB.id]: [] },
        },
        async (method, params) => {
          if (method === 'permissions.rules.list') return { rules: [] };
          if (method === 'permissions.neverRun.list') return { patterns: [] };
          if (method === 'exposure.list') {
            if (delayExposure) {
              return new Promise((r) => { resolveDelayedExposure = r; });
            }
            const sid = (params as { sessionId?: string }).sessionId;
            return {
              exposures: sid === 'sess-a'
                ? [{ surface: 'fetch', origin: 'https://untrusted.example', at: Date.now() }]
                : [],
            };
          }
          if (method === 'exposure.clear') return { cleared: true };
          return {};
        },
      );
      const cmds = createBuiltinSlashCommands();
      let ctrl: FullScreenTuiController | undefined;
      let ready!: () => void;
      const readyP = new Promise<void>((r) => { ready = r; });
      const loopP = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sessA,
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
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        getSize: () => ({ cols: 100, rows: 30 }),
        onReadyController: (c) => { ctrl = c; ready(); },
      });
      await readyP;

      // 1. Open /permissions (exposure tab) on Session A, then emit session.deleted for Session A -> switches to Session B
      await ctrl!.openWorkspaceModal('permissions', { initialTab: 'exposure' });
      await flushMicrotasks();
      expect(frameGridText(ctrl!.getLastFrame())).toContain('untrusted.example');

      harness.emitEvent({
        seq: 2,
        eventId: 'ev-del-a',
        ts: Date.now(),
        sessionId: sessA.id,
        event: { type: 'session.deleted', sessionId: sessA.id },
      });
      await flushMicrotasks();

      // Modal must be closed now; pressing 'c' twice must NEVER call exposure.clear on Session B
      ctrl!.feedInput('c');
      ctrl!.feedInput('c');
      await flushMicrotasks();
      expect(harness.calls.filter((c) => c.method === 'exposure.clear').length).toBe(0);

      // 2. In-flight openWorkspaceModal('permissions') on Session B that resolves AFTER switching away is discarded
      delayExposure = true;
      const openPromise = ctrl!.openWorkspaceModal('permissions', { initialTab: 'exposure' });
      await flushMicrotasks();
      // Switch to Session A while exposure.list is still pending
      harness.emitEvent({
        seq: 3,
        eventId: 'ev-del-b',
        ts: Date.now(),
        sessionId: sessB.id,
        event: { type: 'session.deleted', sessionId: sessB.id },
      });
      await flushMicrotasks();
      resolveDelayedExposure({ exposures: [{ surface: 'fetch', origin: 'https://stale.example', at: Date.now() }] });
      await openPromise;
      await flushMicrotasks();
      expect(frameGridText(ctrl!.getLastFrame())).not.toContain('stale.example');

      ctrl!.exit();
      await loopP;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M4: truncated clusters compute width after sanitizeCellChar across all 4 writers and DiffEngine prevents stale bleed-through', () => {
    // Heart (U+2764, width 1) + 35 combining marks + VS16 (U+FE0F) -> VS16 is truncated past 32 code units,
    // leaving a width-1 sanitized cluster. No writer may emit a continuation cell `''`!
    const truncatedCluster = `❤${'\u0301'.repeat(35)}\ufe0f`;
    const sample = `${truncatedCluster}X`;

    // 1. stringToLine
    const ansiCells = stringToLine(sample);
    expect(ansiCells.length).toBe(2);
    expect(ansiCells[1]!.char).toBe('X');

    // 2. SurfaceCanvas.put
    const canvas = new SurfaceCanvas(10, 1, DEFAULT_DARK_TOKENS);
    canvas.put(0, 0, sample);
    expect(canvas.lines[0]![1]!.char).toBe('X');

    // 3. roleLinesToCells (syntax-highlighter)
    const codeLines = roleLinesToCells([[{ text: sample, role: 'plain' }]], false);
    expect(codeLines[0]!.length).toBe(2);
    expect(codeLines[0]![1]!.char).toBe('X');

    // 4. placeDisplayText (mermaid)
    const row = Array.from({ length: 6 }, () => ' ');
    placeDisplayText(row, 0, sample);
    expect(row[1]).toBe('X');

    // 5. DiffEngine.diff overwrites stale cell even if an orphan `''` continuation cell appears after width-1 char
    const prev = new TerminalBuffer(4, 1);
    prev.shareRow(0, stringToLine('ABCD', { width: 4 }));
    const next = new TerminalBuffer(4, 1);
    next.shareRow(0, [
      { char: 'a', fg: '', bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false },
      { char: '', fg: '', bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false },
      { char: 'C', fg: '', bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false },
      { char: 'D', fg: '', bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false },
    ]);
    const diff = new DiffEngine({ capability: 'none', syncedOutput: false });
    const out = diff.diff(prev, next);
    // Orphan `''` at col 1 must be emitted as space so 'B' from previous frame does not bleed through
    expect(out).toContain('a ');
  });

  test('M5: TerminalInputDecoder drops Super/Hyper/Meta Kitty CSI-u, modifyOtherKeys, and CSI nav chords', () => {
    const dec = new TerminalInputDecoder();
    // Super (8 -> mod=9), Hyper (16 -> mod=17), Meta (32 -> mod=33)
    expect(dec.feed('\x1b[13;9u')).toEqual([]);   // Cmd+Return
    expect(dec.feed('\x1b[27;9u')).toEqual([]);   // Super+Escape
    expect(dec.feed('\x1b[127;9u')).toEqual([]);  // Super+Backspace
    expect(dec.feed('\x1b[1;9A')).toEqual([]);    // Super+Up
    expect(dec.feed('\x1b[13;17u')).toEqual([]);  // Hyper+Return
    expect(dec.feed('\x1b[13;33u')).toEqual([]);  // Meta+Return
    expect(dec.feed('\x1b[27;9;13~')).toEqual([]);// modifyOtherKeys Super+Return

    // Normal Shift+Enter (mod=2) and Ctrl+C (mod=5) still work
    const shiftEnter = dec.feed('\x1b[13;2u');
    expect(shiftEnter).toEqual([{ kind: 'key', name: 'return', shift: true }]);
    const ctrlUp = dec.feed('\x1b[1;5A');
    expect(ctrlUp).toEqual([{ kind: 'key', name: 'up', ctrl: true }]);
  });

  test('M6: graphemeDisplayWidth handles zero-width leads and non-emoji ZWJ/VS16/keycap accurately', () => {
    expect(graphemeDisplayWidth('\u200d\ufe0f')).toBe(0);
    expect(graphemeDisplayWidth('\u0301\ufe0f')).toBe(0);
    expect(graphemeDisplayWidth('a\u200d')).toBe(1);
    expect(graphemeDisplayWidth('a\ufe0f')).toBe(1);
    expect(graphemeDisplayWidth('क\u200d')).toBe(1);
    expect(graphemeDisplayWidth('a\u20e3')).toBe(1);

    // Valid emoji/keycap/flag clusters still measure width 2
    expect(graphemeDisplayWidth('❤\ufe0f')).toBe(2);
    expect(graphemeDisplayWidth('1\ufe0f\u20e3')).toBe(2);
    expect(graphemeDisplayWidth('#\ufe0f\u20e3')).toBe(2);
    expect(graphemeDisplayWidth('🇺🇸')).toBe(2);
    expect(graphemeDisplayWidth('👨‍👩‍👧‍👦')).toBe(2);
  });

  test('M7: compact 80x24 Settings modal renders horizontal topic tabs, cycles topics on Tab, and never focuses hidden topics pane', async () => {
    const entries: SettingsModalEntry[] = [
      { id: 's1', category: 'Autonomy', label: 'Autonomy Level', description: 'desc1', kind: 'cycle', value: 'low' },
      { id: 's2', category: 'Models', label: 'Model', description: 'desc2', kind: 'action', value: 'gpt-5' },
      { id: 's3', category: 'Appearance', label: 'Theme', description: 'desc3', kind: 'cycle', value: 'dark' },
    ];
    const layer = buildSettingsModal({
      entries,
      query: '',
      selectedIndex: 0,
      topicIndex: 0,
      focusRegion: 'topics', // even if stale 'topics', compact mode must keep row selected
      cols: 80,
      rows: 24,
    });
    const hits = (layer as SurfaceLayer & { hitTargets?: Array<{ id: string }> }).hitTargets ?? [];
    expect(hits.some((h) => h.id === 'tab:topic:0')).toBe(true);
    expect(hits.some((h) => h.id === 'tab:topic:1')).toBe(true);
    expect(hits.some((h) => h.id === 'tab:topic:2')).toBe(true);

    // End-to-end key navigation in 80x24 TUI: Tab cycles topics directly instead of focusing hidden sidebar
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-m7-'));
    try {
      const sess = makeFakeSession('sess-m7', 'M7');
      const harness = makeHarnessClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          sessions: [sess],
          messagesBySession: { [sess.id]: [] },
        },
        async (method) => {
          if (method === 'settings.list') return { settings: {} };
          if (method === 'decision.model.get') {
            const usual = { address: 'https://decisions.example.com', model: 'decider' };
            return { main: { address: '', model: '', format: 'decision' }, usual, hosted: usual.address, fallbacks: [], keys: [] };
          }
          return {};
        },
      );
      const cmds = createBuiltinSlashCommands();
      let ctrl: FullScreenTuiController | undefined;
      let ready!: () => void;
      const readyP = new Promise<void>((r) => { ready = r; });
      const loopP = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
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
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        getSize: () => ({ cols: 80, rows: 24 }),
        onReadyController: (c) => { ctrl = c; ready(); },
      });
      await readyP;
      await ctrl!.openWorkspaceModal('settings');
      await flushMicrotasks();
      const before = frameGridText(ctrl!.getLastFrame());
      expect(before).toContain('Autonomy');

      // Press Tab in compact 80x24 -> switches to Models topic
      ctrl!.feedInput('\t');
      await flushMicrotasks();
      const afterTab = frameGridText(ctrl!.getLastFrame());
      expect(afterTab).toContain('Models');

      // Press Left on non-cycle row -> must NOT focus hidden topics pane or break navigation
      ctrl!.feedInput('\x1b[D');
      await flushMicrotasks();
      expect(frameGridText(ctrl!.getLastFrame())).toContain('Models');

      ctrl!.exit();
      await loopP;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M8: Shortcuts Help modal supports scrolling and overflow hints on 80x24 terminals', () => {
    const metrics = measureShortcutsModalScroll(80, 24);
    expect(metrics.maxScroll).toBeGreaterThan(0);

    const topLayer = buildShortcutsHelpModal({ cols: 80, rows: 24, scrollOffset: 0 });
    const topText = layerText(topLayer);
    expect(topText).toContain('more ↓');
    expect(topText).not.toContain('slash commands');

    const bottomLayer = buildShortcutsHelpModal({ cols: 80, rows: 24, scrollOffset: metrics.maxScroll });
    const bottomText = layerText(bottomLayer);
    expect(bottomText).toContain('slash commands');
    expect(bottomText).toContain('more ↑');
  });

  test('M9: /providers Ctrl+X deletes both apiKeyEnv and altApiKeyEnv', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-m9-'));
    try {
      const sess = makeFakeSession('sess-m9', 'M9');
      const harness = makeHarnessClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          sessions: [sess],
          messagesBySession: { [sess.id]: [] },
        },
        async (method, params) => {
          if (method === 'providers.list') {
            return {
              providers: [
                {
                  id: 'google',
                  displayName: 'Google Gemini',
                  apiKeyEnv: 'GEMINI_API_KEY',
                  altApiKeyEnv: 'GOOGLE_API_KEY',
                  configured: true,
                  defaultModels: ['google/gemini-2.5-pro'],
                },
              ],
            };
          }
          if (method === 'models.catalog') return { models: [] };
          if (method === 'drivers.status') return { drivers: [] };
          if (method === 'secrets.delete') {
            const key = (params as { key?: string }).key;
            return { deleted: key === 'GOOGLE_API_KEY' };
          }
          return {};
        },
      );
      const cmds = createBuiltinSlashCommands();
      let ctrl: FullScreenTuiController | undefined;
      let ready!: () => void;
      const readyP = new Promise<void>((r) => { ready = r; });
      const loopP = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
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
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        getSize: () => ({ cols: 100, rows: 30 }),
        onReadyController: (c) => { ctrl = c; ready(); },
      });
      await readyP;
      await ctrl!.openWorkspaceModal('providers');
      await flushMicrotasks();

      // Ctrl+X asks first and then removes, but not while it is held down. F9 in between makes them two presses.
      ctrl!.feedInput('\x18\x18');
      await flushMicrotasks(24);
      expect(harness.calls.some((c) => c.method === 'secrets.delete')).toBe(false);
      ctrl!.feedInput('\x1b[20~\x18');
      await flushMicrotasks(24);

      const deletedKeys = harness.calls
        .filter((c) => c.method === 'secrets.delete')
        .map((c) => (c.params as { key?: string }).key);
      expect(deletedKeys).toContain('GEMINI_API_KEY');
      expect(deletedKeys).toContain('GOOGLE_API_KEY');
      expect(frameGridText(ctrl!.getLastFrame())).toContain('Removed GOOGLE_API_KEY');

      ctrl!.exit();
      await loopP;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M10: Model Workspace clamps selectedIndex against view.flat.length after live refresh shrinks visible rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-m10-'));
    try {
      const sess = makeFakeSession('sess-m10', 'M10');
      const harness = makeHarnessClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          sessions: [sess],
          messagesBySession: { [sess.id]: [] },
        },
        async (method) => {
          if (method === 'models.catalog') {
            return {
              fetchedAt: Date.now(),
              stale: false,
              sources: { modelsDev: 1, liveProviders: 1 },
              models: [
                { id: 'prov1/m1', provider: 'prov1', available: true },
                { id: 'prov2/m1', provider: 'prov2', available: true },
                { id: 'prov3/m1', provider: 'prov3', available: true },
                { id: 'prov4/m1', provider: 'prov4', available: true },
              ],
            };
          }
          if (method === 'models.refresh') {
            // Returns 4 models, all under a SINGLE provider -> view.flat has only 1 provider row!
            return {
              fetchedAt: Date.now(),
              refreshedProviders: 1,
              models: [
                { id: 'prov1/m1', provider: 'prov1', available: true },
                { id: 'prov1/m2', provider: 'prov1', available: true },
                { id: 'prov1/m3', provider: 'prov1', available: true },
                { id: 'prov1/m4', provider: 'prov1', available: true },
              ],
            };
          }
          if (method === 'providers.list') return { providers: [] };
          return {};
        },
      );
      const cmds = createBuiltinSlashCommands();
      let ctrl: FullScreenTuiController | undefined;
      let ready!: () => void;
      const readyP = new Promise<void>((r) => { ready = r; });
      const loopP = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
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
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        getSize: () => ({ cols: 100, rows: 30 }),
        onReadyController: (c) => { ctrl = c; ready(); },
      });
      await readyP;
      await ctrl!.openWorkspaceModal('model');
      await flushMicrotasks();

      // Move down to index 3 (4th provider), then trigger Ctrl+R refresh which shrinks flat to 1 provider row
      ctrl!.feedInput('\x1b[B\x1b[B\x1b[B');
      ctrl!.feedInput('\x12'); // Ctrl+R
      await flushMicrotasks();

      // Pressing Enter must cleanly drill into prov1 (index 0) and show prov1/m1
      ctrl!.feedInput('\r');
      await flushMicrotasks();
      expect(frameGridText(ctrl!.getLastFrame())).toContain('prov1/m1');

      ctrl!.exit();
      await loopP;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M11: MCP form mode renders statusNotice and keeps active input tail + cursor visible without overlapping label', () => {
    const longTarget = 'https://mcp.example.com/v1/workspaces/production/endpoints/very-long-stream-tail-end';
    const layer = buildMcpWorkspaceModal({
      mode: 'form',
      servers: [],
      query: '',
      selectedIndex: 0,
      statusNotice: 'A secret in the address is hidden here. To change the address, type all of it.',
      form: {
        name: 'my-mcp',
        scope: 'project',
        transport: 'http',
        target: longTarget,
        focusedField: 3,
      },
      cols: 80,
      rows: 24,
    });
    const text = layerText(layer);
    expect(text).toContain('A secret in the address is hidden here');
    expect(text).toContain('Address');
    expect(text).toContain('tail-end▏');
  });

  test('L4: openExternalEditor catches mkdtempSync failures when TMPDIR is invalid/missing', () => {
    const prevTmp = process.env['TMPDIR'];
    try {
      process.env['TMPDIR'] = '/nonexistent-dir-for-gv-editor-test/nested';
      const res = openExternalEditor('hello draft', { EDITOR: 'true' });
      expect(res.ok).toBe(false);
      expect(res.text).toBe('hello draft');
      expect(res.error).toBeTruthy();
    } finally {
      if (prevTmp === undefined) delete process.env['TMPDIR'];
      else process.env['TMPDIR'] = prevTmp;
    }
  });

  test('L5: wordBoundaryBack and wordBoundaryForward preserve NFD combining-mark grapheme clusters', () => {
    const nfd = 'e\u0301x foo';
    expect(wordBoundaryForward(nfd, 0)).toBe(3); // after "e\u0301x", never splitting e from \u0301
    expect(wordBoundaryBack(nfd, 4)).toBe(0);    // back over " e\u0301x" cleanly to 0
    const punct = 'a\u0301!';
    expect(wordBoundaryForward(punct, 0)).toBe(2); // after "a\u0301", right before "!"
    expect(wordBoundaryBack(punct, 3)).toBe(0);    // back over "!a\u0301" cleanly to 0
  });

  test('L6: wrapLines preserves newlines and diff/code indentation while stripping ANSI/BiDi', () => {
    const diff = '\x1b[32m+    const limit = 100;\x1b[0m\n-    const limit = 50;\u202e';
    const lines = wrapLines(diff, 60);
    expect(lines).toEqual(['+    const limit = 100;', '-    const limit = 50;']);
    // A path that is wider than the line can be read whole
    expect(wrapLines('In: /home/a/日本/b and on', 10)).toEqual(['In:', '/home/a/日', '本/b and', 'on']);
  });

  test('L7: a reply keeps the links of its Mermaid diagram', () => {
    const sess = makeFakeSession('sess-l7', 'L7');
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-l7-'));
    try {
      const harness = makeHarnessClient({
        ...createInitialClientState(),
        connection: 'connected',
        sessions: [sess],
        messagesBySession: {
          [sess.id]: [{
            id: 'reply',
            sessionId: sess.id,
            role: 'assistant',
            content: '```mermaid\ngraph LR\n  A[Docs] --> B[End]\n  click A "https://example.com/docs"\n```',
            deliveryState: 'sent',
            createdAt: 1,
            updatedAt: 2,
          }],
        },
      });
      const cmds = createBuiltinSlashCommands();
      const state = createInitialTuiState({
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
        writeStdout: () => {},
        subscribeStdin: () => () => {},
        getSize: () => ({ cols: 100, rows: 30 }),
      });
      hydrateSessionTranscript(state);
      const cells = state.transcriptLines.flatMap((l) => (typeof l === 'string' ? [] : isRowGroup(l) ? l.rows(100).flatMap(({ line }) => line) : l));
      const linked = cells.filter((c) => c.link === 'https://example.com/docs');
      expect(linked.map((c) => c.char).join('')).toContain('Docs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('L8: inline approval button hit targets align accurately in noColor mode', () => {
    const frame = buildScreenFrame(
      90,
      24,
      {
        header: {
          model: 'gpt-5',
          driverId: 'native',
          permissionMode: 'ask',
          autonomyLevel: 'low',
          activeFleetCount: 0,
          pendingApprovals: 1,
          queuedCount: 0,
          turnRunning: false,
        },
        splash: {
          version: '4.0.0-test',
          workingDir: '/tmp/ws',
          model: 'gpt-5',
          toolCount: 1,
          noColor: true,
        },
        transcriptLines: [],
        composer: new ComposerBuffer(),
        pendingApproval: {
          id: 'apr-1',
          sessionId: 'sess-1',
          turnId: 'turn-1',
          callId: 'call-1',
          status: 'pending',
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'ls -la',
          createdAt: Date.now(),
        },
        queued: [],
        fleetPaneOpen: false,
        fleetNodes: [],
        theme: resolveTuiTheme('plain'),
        noColor: true,
      },
      0,
    );
    const yHit = frame.modalHitTargets?.find((h) => h.id === 'approval:y:apr-1');
    expect(yHit).toBeDefined();
    const rowText = frame.rows[yHit!.y]!;
    expect(rowText.slice(yHit!.x, yHit!.x + yHit!.width)).toBe('[y] once');
  });

  test('L9: compact Autonomy Slider (< 90 cols) says that the decision model does not answer', () => {
    const layer = buildAutonomyModal({
      currentLevel: 'medium',
      selectedIndex: 2,
      decisionModel: {
        decisionModelAvailable: false,
        fallbackActive: true,
        decisionModelFails: true,
        fallbackReason: 'The decision model does not answer, so Medium asks you about everything but reading, and High acts like Max.',
      },
      cols: 80,
      rows: 24,
    });
    expect(layerText(layer)).toContain('⚠ The decision model does not answer');
  });

  test('L10 (TUI): startSubscriptionAuthFlow passes remote: true over --ssh', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-l10-'));
    try {
      const sess = makeFakeSession('sess-l10', 'L10');
      const harness = makeHarnessClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          sessions: [sess],
          messagesBySession: { [sess.id]: [] },
        },
        async (method) => {
          if (method === 'providers.list') {
            return {
              providers: [
                {
                  id: 'openai-codex',
                  displayName: 'OpenAI Codex',
                  configured: false,
                  defaultModels: ['openai-codex/gpt-5'],
                },
              ],
            };
          }
          if (method === 'models.catalog') return { models: [] };
          if (method === 'drivers.status') return { drivers: [] };
          if (method === 'auth.subscription.start') {
            return {
              flowId: 'flow-ssh-1',
              provider: 'openai-codex',
              kind: 'pkce',
              status: 'pending',
              authorizationUrl: 'https://auth.example.test/pkce',
              localCallbackListening: false,
            };
          }
          return {};
        },
      );
      const cmds = createBuiltinSlashCommands();
      let ctrl: FullScreenTuiController | undefined;
      let ready!: () => void;
      const readyP = new Promise<void>((r) => { ready = r; });
      const loopP = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'plain',
        initialModeOverride: undefined,
        noColor: true,
        quiet: false,
        verbose: false,
        sshActive: true,
        toolCount: 1,
        initialHistory: [],
        commands: cmds,
        slashMap: buildSlashCommandMap(cmds),
        getEffectiveTheme: () => resolveTuiTheme('plain'),
        executeLine: async () => {},
        writeStdout: () => {},
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        getSize: () => ({ cols: 100, rows: 30 }),
        onReadyController: (c) => { ctrl = c; ready(); },
      });
      await readyP;
      await ctrl!.openWorkspaceModal('providers', { initialQuery: 'openai-codex', autoConfigure: true });
      await flushMicrotasks();

      const startCall = harness.calls.find((c) => c.method === 'auth.subscription.start');
      expect(startCall).toEqual({
        method: 'auth.subscription.start',
        params: { provider: 'openai-codex', remote: true },
      });

      ctrl!.exit();
      await loopP;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
