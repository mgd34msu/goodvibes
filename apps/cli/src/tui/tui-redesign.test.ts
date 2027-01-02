import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import type { DecisionModelSettings } from '@goodvibes/contracts/decision-model';
import { buildSlashCommandMap, buildWriteQuitCommitMessage, collectWriteQuitChanges, createBuiltinSlashCommands, executeWriteQuit, isVimQuitShortcut } from '../commands.ts';
import { ComposerBuffer } from './composer.ts';
import { buildScreenFrame, renderUserMessageCard } from './compositor.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './session-loop.ts';
import { DEFAULT_DARK_TOKENS, resolveTuiTheme } from './themes.ts';
import { stripAnsi } from './width.ts';

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

/** A press of its own, not a key that is still held down: F9 does nothing, but it comes in between. */
function pressAnew(ctrl: FullScreenTuiController, key: string): void {
  ctrl.feedInput('\x1b[20~');
  ctrl.feedInput(key);
}

const NO_DECISION_MODEL: DecisionModelSettings = {
  main: { address: '', model: '', format: 'decision' },
  usual: { address: 'https://decisions.example.com', model: 'decider' },
  hosted: 'https://decisions.example.com',
  fallbacks: [],
  keys: [],
};

function makeFakeClient(
  initialState: ClientRuntimeState,
  onCall: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): GoodVibesClient {
  const state = initialState;
  const fake = {
    getState: () => state,
    serviceNow: () => Date.now(),
    openDrivers: async () => {},
    getActiveRoute: () => ({ kind: 'loopback', url: 'ws://127.0.0.1:4878/ws' }),
    subscribe: () => () => {},
    subscribeState: () => () => {},
    subscribeEvents: () => () => {},
    call: async (method: string, params?: Record<string, unknown>) => (
      method === 'decision.model.get' ? NO_DECISION_MODEL : onCall(method, params ?? {})),
    loadSessionDetail: async () => {},
  };
  return fake as unknown as GoodVibesClient;
}

function gridText(ctrl: FullScreenTuiController): string {
  const frame = ctrl.getLastFrame();
  if (!frame) return '';
  return frame.grid.cells
    .map((row) => row.map((c) => c.char || ' ').join('').trimEnd())
    .join('\n');
}

describe('TUI Redesign — main visual parity, bottom-aligned transcript, and interactive modals', () => {
  test('header is 1 clean gradient row + blank gap (no rule), composer is borderless tinted block, transcript is bottom-aligned', () => {
    const theme = resolveTuiTheme('goodvibes-dark', {});
    const card = renderUserMessageCard('Audit src/rate-limit.ts', 100, theme, false);
    const frame = buildScreenFrame(
      100,
      26,
      {
        header: {
          driverId: 'native',
          model: 'Claude Sonnet 4.6',
          permissionMode: 'ask',
          autonomyLevel: 'low',
          gitBranch: 'main',
          gitDirty: true,
          activeFleetCount: 0,
          pendingApprovals: 0,
          queuedCount: 0,
          turnRunning: false,
          sessionTitle: 'Audit rate-limit',
          version: '4.0.0',
          where: 'this computer',
          contextPercent: 1,
        },
        splash: { workingDir: '/tmp', model: 'Claude Sonnet 4.6', provider: 'native', toolCount: 12 },
        transcriptLines: [...card, 'Checked src/rate-limit.ts.'],
        composer: new ComposerBuffer(),
        queued: [],
        fleetPaneOpen: false,
        fleetNodes: [],
        theme,
      },
      0,
    );

    const plain = frame.rows.map((r) => stripAnsi(r));
    // 1. Clean 1-row header + blank gap (NO horizontal rule)
    expect(plain[0]).toContain('GoodVibes 4.0.0');
    expect(plain[0]).toContain('Audit rate-limit');
    expect(plain[0]).toContain('this computer');
    expect(plain[1]?.trim()).toBe('');
    expect(plain[1]).not.toContain('────');

    // 2. Bottom-aligned transcript (top viewport rows are blank, content sits near bottom above composer!)
    expect(plain[2]?.trim()).toBe('');
    expect(plain[3]?.trim()).toBe('');
    const userRowIdx = plain.findIndex((r) => r.includes('Audit src/rate-limit.ts'));
    const replyRowIdx = plain.findIndex((r) => r.includes('Checked src/rate-limit.ts.'));
    expect(userRowIdx).toBeGreaterThan(10);
    expect(replyRowIdx).toBeGreaterThan(userRowIdx);

    // 3. Borderless tinted composer (NO ugly `╭─ Prompt` ASCII box, NO `❯`)
    const fullText = plain.join('\n');
    expect(fullText).not.toContain('╭─ Prompt');
    expect(fullText).not.toContain('╰─');
    expect(fullText).toContain('Ask anything, or type / for commands and @ for files');
    expect(fullText).toContain('╻▄');
    expect(fullText).toContain('╹▀');

    // 4. Crisp 1-row status bar at bottom with Autonomy Slider + shift+tab + ctrl+k menu + branch/context/model
    const statusBar = plain.at(-1) ?? '';
    expect(statusBar).toContain('Autonomy:');
    expect(statusBar).toContain('low');
    expect(statusBar).toContain('shift+tab');
    expect(statusBar).toContain('context 1%');
    expect(statusBar).toContain('model Claude Sonnet 4.6');
    expect(statusBar).toContain('ctrl+k');
    expect(statusBar).toContain('menu');

    // 5. Truecolor GOODVIBES_THEME tokens (`#2d2e48` backgroundElement) applied on composer & user card cells
    const bgColors = new Set(frame.grid.cells.flatMap((row) => row.map((c) => c.bg)).filter(Boolean));
    expect(bgColors.has(DEFAULT_DARK_TOKENS.backgroundElement)).toBe(true);
  });

  test('slash commands (/settings, /autonomy, /theme, /sessions, /modules, /model, /diff, /mcp, /help) open real interactive borderless modals', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-redesign-'));
    try {
      const sess1: SessionRecord = {
        id: 'sess-1',
        projectId: 'proj-1',
        title: 'Primary Session',
        driverId: 'native',
        model: 'gpt-5',
        status: 'idle',
        activeTurnId: null,
        createdAt: 1,
        updatedAt: 1,
      };
      const sess2: SessionRecord = {
        ...sess1,
        id: 'sess-2',
        title: 'Secondary Session',
      };
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const client = makeFakeClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          cursor: 1,
          sessions: [sess1, sess2],
          messagesBySession: { 'sess-1': [], 'sess-2': [] },
        },
        async (method, params) => {
          calls.push({ method, params });
          if (method === 'autonomy.get') {
            return {
              level: 'low',
              configuredLevel: 'low',
              effectiveLevel: 'low',
              decisionModelAvailable: false,
              fallbackActive: false,
              spec: { level: 'low', label: 'low', description: 'HITL prompts' },
            };
          }
          if (method === 'autonomy.set') {
            return {
              level: params['level'],
              permissionMode: 'jev-decides',
              spec: { level: params['level'], label: String(params['level']) },
            };
          }
          if (method === 'modules.list') {
            return {
              modules: [
                { id: 'mod-memory', name: 'Memory', category: 'core', description: 'Semantic memory', enabled: false, builtIn: false },
                { id: 'mod-power', name: 'Power', category: 'ops', description: 'Keep awake', enabled: true, builtIn: false },
              ],
            };
          }
          if (method === 'providers.list') {
            return {
              providers: [{ id: 'openai', displayName: 'OpenAI', configured: true, defaultModels: ['gpt-5'] }],
            };
          }
          if (method === 'git.status') return { branch: 'main', totalAdditions: 0, totalDeletions: 0, files: [] };
          if (method === 'git.diff') return { diff: '' };
          if (method === 'mcp.servers.list') return { servers: [] };
          if (method === 'settings.get') return { key: params['key'], value: undefined };
          return { ok: true };
        },
      );

      const cmds = createBuiltinSlashCommands();
      const slashMap = buildSlashCommandMap(cmds);
      let ctrl: FullScreenTuiController | undefined;
      let resolveReady!: () => void;
      const ready = new Promise<void>((r) => { resolveReady = r; });

      const loop = runFullScreenTuiSession({
        client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess1,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: false,
        quiet: false,
        verbose: false,
        toolCount: 8,
        initialHistory: [],
        commands: cmds,
        slashMap,
        getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, {}, dir, probedMode),
        executeLine: async (line, hooks) => {
          if (line.startsWith('/')) {
            const [name, ...rest] = line.slice(1).split(/\s+/);
            const cmd = name ? slashMap.get(name.toLowerCase()) : undefined;
            if (cmd) {
              await cmd.run(rest, {
                client,
                sessionId: hooks.getSessionId(),
                projectId: 'proj-1',
                cwd: dir,
                dataDir: dir,
                nextCheckpointNum: () => 1,
                write: hooks.out,
                toggleAgentPane: () => false,
                setSessionId: hooks.setSessionId,
                getTheme: hooks.getTheme,
                setTheme: hooks.setThemeId,
                openPalette: hooks.openPalette,
                openWorkspaceModal: hooks.openWorkspaceModal,
                clearScreen: hooks.clearTranscript,
                exit: hooks.exitTui,
              });
            }
          }
        },
        writeStdout: () => {},
        getSize: () => ({ cols: 110, rows: 30 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; resolveReady(); },
      });
      await ready;

      // 1. Typing `/` opens the live floating slash-command autocomplete overlay
      ctrl!.feedInput('/set');
      const acText = stripAnsi(ctrl!.getLastFrame()!.rows.join('\n'));
      expect(acText).toContain('/settings');
      expect(acText).toContain('/setup');

      // 2. Submitting `/settings` opens the interactive Settings Modal (borderless `#232438` panel, NO `╭──╮`)
      ctrl!.feedInput('tings\r');
      await flushMicrotasks();
      await flushMicrotasks();
      const settingsView = gridText(ctrl!);
      expect(settingsView).toContain('✦ Settings');
      expect(settingsView).toContain('Autonomy Level');
      expect(settingsView).toContain('Sandbox for Commands');
      expect(settingsView).not.toContain('Autonomy Slider');
      expect(settingsView).toContain('Appearance');
      expect(settingsView).not.toContain('╭──');
      // Typing in search filters across all 12 topics live
      ctrl!.feedInput('theme');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('Theme  [Appearance]');
      // First Esc clears search query back to 12-topic sidebar; second Esc closes Settings
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('✦ Settings');
      expect(gridText(ctrl!)).toContain('Autonomy');
      pressAnew(ctrl!, '\x1b');
      await flushMicrotasks();
      expect(gridText(ctrl!)).not.toContain('✦ Settings');

      // 3. Submitting `/autonomy` opens the interactive Autonomy Slider Modal with 2-step YOLO! confirm
      ctrl!.feedInput('/autonomy\r');
      await flushMicrotasks();
      await flushMicrotasks();
      const autoView = gridText(ctrl!);
      expect(autoView).toContain('✦ Autonomy Slider');
      expect(autoView).toContain('YOLO!');
      // Slide right from `low` -> `medium` -> `high` and apply
      ctrl!.feedInput('\x1b[C\x1b[C\r');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'autonomy.set' && c.params['level'] === 'high')).toBe(true);

      // 4. Submitting `/theme` opens the Theme Picker Modal with live preview & Esc revert
      ctrl!.feedInput('/theme\r');
      await flushMicrotasks();
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('✦ Themes');
      ctrl!.feedInput('\x1b[B'); // Down arrow previews next theme
      ctrl!.feedInput('\x1b');   // Esc reverts cleanly
      await flushMicrotasks();

      // 5. Submitting `/modules` opens interactive Modules modal & Space toggles live via `modules.setEnabled`
      await ctrl!.openWorkspaceModal('modules');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('✦ Modules');
      expect(gridText(ctrl!)).toContain('mod-memory');
      ctrl!.feedInput(' ');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'modules.setEnabled' && c.params['moduleId'] === 'mod-memory' && c.params['enabled'] === true)).toBe(true);
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // 6. All modal-backed slash commands route directly to their real interactive modal (zero plain "Usage:" dumps)
      for (const [slash, expectedTitle] of [
        ['/sessions', '✦ Chats'],
        ['/model', '✦ Models'],
        ['/diff', '✦ Changes'],
        ['/mcp', '✦ MCP Servers'],
        ['/help', '✦ Keys'],
      ] as const) {
        const [name] = slash.slice(1).split(/\s+/);
        const cmd = slashMap.get(name!);
        expect(cmd).toBeDefined();
        let openedKind: string | null = null;
        await cmd!.run([], {
          client,
          sessionId: sess1.id,
          projectId: 'proj-1',
          cwd: dir,
          dataDir: dir,
          nextCheckpointNum: () => 1,
          write: () => {},
          toggleAgentPane: () => false,
          setSessionId: () => {},
          setTheme: () => {},
          openWorkspaceModal: async (k) => {
            openedKind = k;
            await ctrl!.openWorkspaceModal(k);
          },
          exit: () => {},
        });
        await flushMicrotasks();
        expect(openedKind).not.toBeNull();
        expect(gridText(ctrl!)).toContain(expectedTitle);
        pressAnew(ctrl!, '\x1b');
        await flushMicrotasks();
      }

      ctrl!.exit();
      await loop;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('every modal adapts cleanly: real daemon settings, in-modal notices, mouse wheel/clicks, Tab scope/category/prefill, auto theme, and MCP import', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-adapt-'));
    try {
      const sess1: SessionRecord = {
        id: 'sess-1',
        projectId: 'proj-1',
        title: 'Primary Session',
        driverId: 'native',
        model: 'gpt-5',
        branchName: 'feat/ui',
        status: 'idle',
        activeTurnId: null,
        createdAt: 1,
        updatedAt: 1,
      };
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const client = makeFakeClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          cursor: 1,
          sessions: [sess1],
          loadedSessions: { 'sess-1': true },
          messagesBySession: {
            'sess-1': [
              { id: 'm1', sessionId: 'sess-1', role: 'user', content: 'hi', createdAt: 1, updatedAt: 1, deliveryState: 'sent' },
              { id: 'm2', sessionId: 'sess-1', role: 'assistant', content: 'hello', createdAt: 2, updatedAt: 2, deliveryState: 'sent' },
            ],
          },
        },
        async (method, params) => {
          calls.push({ method, params });
          if (method === 'settings.get') {
            if (params['key'] === 'automation.enabled') return { key: 'automation.enabled', value: true };
            if (params['key'] === 'safety.sandbox') return { key: 'safety.sandbox', value: true };
            if (params['key'] === 'memory.enabled') return { key: 'memory.enabled', value: false };
            return { key: params['key'], value: undefined };
          }
          if (method === 'autonomy.get') {
            return { level: 'medium', configuredLevel: 'medium', effectiveLevel: 'low', decisionModelAvailable: false, fallbackActive: true };
          }
          if (method === 'autonomy.set') {
            return { level: params['level'], fallbackActive: false };
          }
          if (method === 'providers.list') {
            return {
              providers: [
                { id: 'openai', displayName: 'OpenAI', configured: true, defaultModels: ['gpt-5', 'gpt-5-mini'] },
                { id: 'ollama', displayName: 'Ollama', configured: false, defaultModels: ['llama3'] },
              ],
            };
          }
          if (method === 'git.status') {
            return {
              branch: 'feat/ui',
              files: [
                { path: 'src/a.ts', indexStatus: ' ', worktreeStatus: 'M', staged: false },
                { path: 'src/b.ts', indexStatus: 'M', worktreeStatus: ' ', staged: true },
              ],
            };
          }
          if (method === 'git.diff') return { diff: '' };
          if (method === 'workspace.files') return { files: ['sample-note.md'], total: 1, isListing: false };
          if (method === 'mcp.servers.list') return { servers: [] };
          if (method === 'mcp.servers.importProjectConfig') return { imported: ['github'], warnings: [] };
          if (method === 'modules.list') {
            return {
              modules: [
                { id: 'mod-memory', name: 'Memory', category: 'intelligence', description: 'Semantic memory', enabled: false, builtIn: false },
                { id: 'mod-power', name: 'Power', category: 'ops', description: 'Keep awake', enabled: true, builtIn: false },
              ],
            };
          }
          return { ok: true };
        },
      );

      const cmds = createBuiltinSlashCommands();
      const slashMap = buildSlashCommandMap(cmds);
      let ctrl: FullScreenTuiController | undefined;
      let resolveReady!: () => void;
      const ready = new Promise<void>((r) => { resolveReady = r; });

      const loop = runFullScreenTuiSession({
        client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess1,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: false,
        quiet: false,
        verbose: false,
        toolCount: 8,
        initialHistory: [],
        commands: cmds,
        slashMap,
        getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, {}, dir, probedMode),
        executeLine: async () => {},
        writeStdout: () => {},
        getSize: () => ({ cols: 112, rows: 30 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; resolveReady(); },
      });
      await ready;
      await flushMicrotasks();

      // 1. Settings reads REAL daemon value for `automation.enabled === true`, toggles via click, and renders in-modal notice
      await ctrl!.openWorkspaceModal('settings');
      await flushMicrotasks();
      ctrl!.feedInput('automation');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('● on');
      const autoRowHit = ctrl!.getLastFrame()!.modalHitTargets?.find((h) => h.id === 'setting:toggle:automation');
      expect(autoRowHit).toBeDefined();
      // SGR mouse left click (1-based col/row) toggles `automation.enabled` -> off and displays in-modal confirmation!
      ctrl!.feedInput(`\x1b[<0;${autoRowHit!.x + 2};${autoRowHit!.y + 1}M`);
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'settings.set' && c.params['key'] === 'automation.enabled' && c.params['value'] === false)).toBe(true);
      expect(gridText(ctrl!)).toContain('○ off');
      expect(gridText(ctrl!)).toContain('✓ Schedules and Watchers: off');
      ctrl!.feedInput('\x1b'); // clear search
      pressAnew(ctrl!, '\x1b'); // close Settings
      await flushMicrotasks();

      // 2. Command Palette (Ctrl+K) deduplicates modal entries & Tab fills composer with `/settings `
      ctrl!.feedInput('\x0b');
      await flushMicrotasks();
      ctrl!.feedInput('/settings');
      await flushMicrotasks();
      const palHits = ctrl!.getLastFrame()!.modalHitTargets?.filter((h) => h.id.startsWith('picker:')) ?? [];
      expect(palHits.length).toBe(1);
      ctrl!.feedInput('\t'); // Tab fills composer instead of executing
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('┃  /settings');

      // 3. Model Workspace: opens to Provider List first, Tab cycles category (`all` -> `free`), Ctrl+A toggles availableOnly (`· ready`), clickable filter tabs work
      await ctrl!.openWorkspaceModal('model');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('group: provider · all');
      pressAnew(ctrl!, '\t');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('group: provider · free');
      ctrl!.feedInput('\x01'); // Ctrl+A toggles availableOnly
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('· ready');
      const availTab = ctrl!.getLastFrame()!.modalHitTargets?.find((h) => h.id === 'tab:avail');
      expect(availTab).toBeDefined();
      ctrl!.feedInput(`\x1b[<0;${availTab!.x + 1};${availTab!.y + 1}M`);
      await flushMicrotasks();
      expect(gridText(ctrl!)).not.toContain('· ready');
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // 4. Changes modal: Tab cycles scope, clicking `tab:staged` switches directly to staged, `m` marks reviewed
      await ctrl!.openWorkspaceModal('changes');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('src/a.ts');
      ctrl!.feedInput('m');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('reviewed');
      const stagedTab = ctrl!.getLastFrame()!.modalHitTargets?.find((h) => h.id === 'tab:staged');
      expect(stagedTab).toBeDefined();
      ctrl!.feedInput(`\x1b[<0;${stagedTab!.x + 1};${stagedTab!.y + 1}M`);
      await flushMicrotasks();
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('src/b.ts');
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // 5. Theme Picker includes `Auto` entry & mouse wheel moves selection cleanly
      await ctrl!.openWorkspaceModal('theme');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('Auto (');
      ctrl!.feedInput('\x1b[<65;10;10M'); // mouse wheel down inside modal
      await flushMicrotasks();
      pressAnew(ctrl!, '\x1b');
      await flushMicrotasks();

      // 6. Sessions modal displays branch name and message count
      await ctrl!.openWorkspaceModal('sessions');
      await flushMicrotasks();
      const sessView = gridText(ctrl!);
      expect(sessView).toContain('Branch: feat/ui');
      expect(sessView).toContain('Messages: 2');
      pressAnew(ctrl!, '\x1b');
      await flushMicrotasks();

      // 7. MCP modal `Ctrl+O` requires 2-step confirmation before importing `.mcp.json` via `mcp.servers.importProjectConfig`
      await ctrl!.openWorkspaceModal('mcp');
      await flushMicrotasks();
      ctrl!.feedInput('\x0f');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'mcp.servers.importProjectConfig')).toBe(false);
      expect(gridText(ctrl!)).toContain('Press Ctrl+O again within 5s');
      pressAnew(ctrl!, '\x0f');
      await flushMicrotasks();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'mcp.servers.importProjectConfig')).toBe(true);
      expect(gridText(ctrl!)).toContain('Took over 1 MCP server');
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // 8. Two-column Shortcuts Help (`?`) renders real sections (`✦ screens`, `✦ slash commands`)
      await ctrl!.openWorkspaceModal('help');
      await flushMicrotasks();
      const helpView = gridText(ctrl!);
      expect(helpView).toContain('✦ Keys');
      expect(helpView).toContain('✦ screens');
      expect(helpView).toContain('✦ slash commands');
      pressAnew(ctrl!, '\x1b');
      await flushMicrotasks();

      // 9. Settings Autonomy: row 1 shows slider & cycles inline; row 2 (`OS Contained Sandbox`) hides slider; Left in topics NEVER toggles sandbox; modal height stays 100% locked across all topics, rows, and search!
      const modalBounds = (): { top: number; bottom: number } => {
        const rows = ctrl!.getLastFrame()!.grid.cells.map((r) => r.map((c) => c.char || ' ').join(''));
        return {
          top: rows.findIndex((r) => r.includes('▄▄▄▄')),
          bottom: rows.findIndex((r) => r.includes('▀▀▀▀')),
        };
      };
      await ctrl!.openWorkspaceModal('settings');
      await flushMicrotasks();
      const baseSettingsBounds = modalBounds();
      expect(baseSettingsBounds.top).toBeGreaterThanOrEqual(0);
      expect(baseSettingsBounds.bottom).toBeGreaterThan(baseSettingsBounds.top);
      const settingsAutonomy = gridText(ctrl!);
      expect(settingsAutonomy).toContain('Autonomy Level');
      expect(settingsAutonomy).toContain('YOLO!');
      ctrl!.feedInput('\x1b[C'); // Right arrow cycles Autonomy Level inline!
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'autonomy.set')).toBe(true);

      // Move down past the decision model to the sandbox row: Autonomy slider MUST disappear, sandbox description MUST show, AND modal bounds MUST NOT JUMP!
      ctrl!.feedInput('\x1b[B');
      ctrl!.feedInput('\x1b[B');
      await flushMicrotasks();
      const sandboxRowView = gridText(ctrl!);
      expect(sandboxRowView).not.toContain('YOLO!');
      expect(sandboxRowView).toContain('Its key: safety.sandbox');
      expect(modalBounds()).toEqual(baseSettingsBounds);

      // Right on a toggle row MUST NOT flip it; Left moves to topic rail; pressing Left AGAIN in topic rail MUST NOT flip sandbox!
      const sandboxCallsBefore = calls.filter((c) => c.method === 'settings.set' && c.params['key'] === 'safety.sandbox').length;
      ctrl!.feedInput('\x1b[C'); // Right on toggle -> no-op
      ctrl!.feedInput('\x1b[D'); // Left on toggle -> focuses topic rail
      ctrl!.feedInput('\x1b[D'); // Left again in topic rail -> strict no-op (must NEVER toggle sandbox!)
      ctrl!.feedInput('\x1b[D'); // Left yet again -> strict no-op
      await flushMicrotasks();
      const sandboxCallsAfter = calls.filter((c) => c.method === 'settings.set' && c.params['key'] === 'safety.sandbox').length;
      expect(sandboxCallsAfter).toBe(sandboxCallsBefore);

      // Walk through ALL remaining Settings topics & search — modal bounds MUST stay 100% locked without jumping!
      for (let t = 1; t < 8; t += 1) {
        ctrl!.feedInput('\x1b[B');
        expect(modalBounds()).toEqual(baseSettingsBounds);
      }
      ctrl!.feedInput('sandbox');
      expect(modalBounds()).toEqual(baseSettingsBounds);
      ctrl!.feedInput('\x1b'); // clear search
      expect(modalBounds()).toEqual(baseSettingsBounds);
      pressAnew(ctrl!, '\x1b'); // close Settings
      await flushMicrotasks();

      // 10. Command Palette & Autonomy modal bounds stay rock-steady when filtering / entering YOLO confirm!
      ctrl!.feedInput('\x0b');
      await flushMicrotasks();
      const palBoundsAll = modalBounds();
      ctrl!.feedInput('/settings');
      expect(modalBounds()).toEqual(palBoundsAll);
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      await ctrl!.openWorkspaceModal('autonomy');
      await flushMicrotasks();
      const autoBounds = modalBounds();
      ctrl!.feedInput('\x1b[F\r'); // End -> YOLO! -> confirm prompt
      expect(modalBounds()).toEqual(autoBounds);
      ctrl!.feedInput('\x1b'); // cancel YOLO confirm
      pressAnew(ctrl!, '\x1b'); // close Autonomy
      await flushMicrotasks();

      // 11. Slash completion filters strictly to matching command names/aliases (`/autonomy` shows ONLY `/autonomy`, NOT `/agent`), AND `@file` popup resolves real workspace files!
      ctrl!.feedInput('\x15'); // clear composer
      ctrl!.feedInput('/autonomy');
      const autoPopupText = stripAnsi(ctrl!.getLastFrame()!.rows.join('\n'));
      expect(autoPopupText).toContain('/autonomy');
      expect(autoPopupText).not.toContain('/agent');
      const popupHits = ctrl!.getLastFrame()!.modalHitTargets?.filter((h) => h.id.startsWith('popup:')) ?? [];
      expect(popupHits.length).toBe(1);
      ctrl!.feedInput('\t'); // Tab keeps `/autonomy`
      expect(gridText(ctrl!)).toContain('┃  /autonomy');
      expect(gridText(ctrl!)).not.toContain('┃  /agent');

      // `@file` popup with what the service finds
      ctrl!.feedInput('\x15'); // clear composer
      ctrl!.feedInput('@sam');
      await flushMicrotasks();
      const atPopup = gridText(ctrl!);
      expect(atPopup).toContain('workspace files');
      expect(atPopup).toContain('@sample-note.md');
      ctrl!.feedInput('\x15');

      ctrl!.exit();
      await loop;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Live model refresh (models.catalog + Ctrl+R models.refresh) and modal-backed /providers, /drivers, /permissions, /effort, and resource inspectors replace raw text dumps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-modals-class-'));
    try {
      const sess1: SessionRecord = {
        id: 'sess-1',
        projectId: 'proj-1',
        title: 'Primary Session',
        driverId: 'native',
        model: 'openrouter/auto',
        branchName: 'main',
        status: 'idle',
        activeTurnId: null,
        createdAt: 1,
        updatedAt: 1,
      };
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      let openaiConfigured = false;
      let codexSubConfigured = false;
      let catalogRefreshed = false;
      const rules = [{ id: 'rule-1', toolName: 'shell.exec', action: 'allow', scope: 'workspace' }];
      const neverRun = [{ id: 'nr-1', pattern: 'rm -rf /', label: 'Block root wipe' }];
      let exposures = [{ surface: 'web.fetch', origin: 'https://example.com', at: 1_700_000_000_000 }];
      let scheduleEnabled = true;

      const makeCatalogModels = () => [
        {
          id: 'multi/deepseek-r1',
          bareModelName: 'deepseek-r1',
          provider: 'multi',
          displayName: 'DeepSeek R1 (Multi-Provider)',
          pricingTier: 'free',
          qualityTier: 'frontier',
          contextWindow: 128_000,
          capabilities: { toolCalling: true, reasoning: true },
          source: 'synthetic',
          available: true,
          synthetic: {
            canonicalId: 'deepseek-r1',
            backendCount: 2,
            configuredBackendCount: 2,
            backends: [
              { id: 'openrouter/deepseek/deepseek-r1:free', provider: 'openrouter', available: true },
              { id: 'groq/deepseek-r1', provider: 'groq', available: true },
            ],
          },
        },
        {
          id: 'openrouter/auto',
          bareModelName: 'auto',
          provider: 'openrouter',
          displayName: 'OpenRouter Auto',
          pricingTier: 'paid',
          qualityTier: 'strong',
          contextWindow: 200_000,
          inputPerMTok: 1,
          outputPerMTok: 3,
          capabilities: { toolCalling: true, reasoning: true },
          source: catalogRefreshed ? 'live' : 'builtin',
          available: true,
        },
        {
          id: 'openrouter/deepseek/deepseek-r1:free',
          bareModelName: 'deepseek-r1:free',
          provider: 'openrouter',
          displayName: 'DeepSeek R1',
          pricingTier: 'free',
          qualityTier: 'frontier',
          contextWindow: 128_000,
          source: 'models.dev',
          available: true,
        },
        {
          id: 'groq/openai/gpt-oss-120b',
          bareModelName: 'gpt-oss-120b',
          provider: 'groq',
          displayName: 'GPT OSS 120B',
          pricingTier: 'free',
          qualityTier: 'strong',
          contextWindow: 131_072,
          source: 'live',
          available: true,
        },
        {
          id: 'deepseek/deepseek-r1',
          bareModelName: 'deepseek-r1',
          provider: 'deepseek',
          displayName: 'DeepSeek R1',
          pricingTier: 'paid',
          qualityTier: 'frontier',
          contextWindow: 128_000,
          source: 'models.dev',
          available: false,
        },
        ...(catalogRefreshed
          ? [
              {
                id: 'openrouter/anthropic/claude-opus-4-6',
                bareModelName: 'claude-opus-4-6',
                provider: 'openrouter',
                displayName: 'Claude Opus 4.6',
                pricingTier: 'paid',
                qualityTier: 'frontier',
                contextWindow: 1_000_000,
                maxOutputTokens: 128_000,
                inputPerMTok: 15,
                outputPerMTok: 75,
                capabilities: { toolCalling: true, reasoning: true, multimodal: true },
                source: 'live',
                available: true,
              },
            ]
          : []),
        {
          id: 'openai/gpt-5.4',
          bareModelName: 'gpt-5.4',
          provider: 'openai',
          displayName: 'GPT-5.4',
          pricingTier: 'paid',
          qualityTier: 'frontier',
          contextWindow: 400_000,
          inputPerMTok: 2.5,
          outputPerMTok: 10,
          source: 'models.dev',
          available: openaiConfigured,
        },
      ];

      const client = makeFakeClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          cursor: 1,
          sessions: [sess1],
          messagesBySession: { 'sess-1': [] },
          checkpointsBySession: {
            'sess-1': [{ id: 'cp-1', sessionId: 'sess-1', label: 'Turn 1', refName: 'refs/goodvibes/cp-1', commitSha: 'abcdef123456', createdAt: 1_700_000_000_000 }],
          },
        },
        async (method, params) => {
          calls.push({ method, params });
          if (method === 'models.catalog') {
            return {
              models: makeCatalogModels(),
              fetchedAt: 1_700_000_000_000,
              stale: false,
              sources: { modelsDev: 1, liveProviders: catalogRefreshed ? 1 : 0, builtin: 1 },
              reports: [],
            };
          }
          if (method === 'models.refresh') {
            catalogRefreshed = true;
            return {
              models: makeCatalogModels(),
              fetchedAt: Date.now(),
              stale: false,
              refreshedProviders: 1,
              added: 1,
              removed: 0,
              modelsDevStatus: 'fetched',
              sources: { modelsDev: 1, liveProviders: 1, builtin: 0 },
              reports: [],
            };
          }
          if (method === 'providers.list') {
            return {
              providers: [
                { id: 'openrouter', displayName: 'OpenRouter', protocol: 'openai', apiKeyEnv: 'OPENROUTER_API_KEY', configured: true, defaultModels: ['openrouter/auto'] },
                { id: 'groq', displayName: 'Groq', protocol: 'openai', apiKeyEnv: 'GROQ_API_KEY', configured: true, defaultModels: ['groq/openai/gpt-oss-120b'] },
                { id: 'deepseek', displayName: 'DeepSeek', protocol: 'openai', apiKeyEnv: 'DEEPSEEK_API_KEY', configured: false, defaultModels: ['deepseek/deepseek-r1'] },
                { id: 'openai', displayName: 'OpenAI', protocol: 'openai', apiKeyEnv: 'OPENAI_API_KEY', configured: openaiConfigured, defaultModels: ['openai/gpt-5.4'] },
                { id: 'openai-codex', displayName: 'OpenAI ChatGPT / Codex Subscription', protocol: 'openai', apiKeyEnv: 'OPENAI_CODEX_ACCESS_TOKEN', configured: codexSubConfigured, defaultModels: ['openai-codex/gpt-5.4'] },
                { id: 'github-copilot', displayName: 'GitHub Copilot', protocol: 'openai', apiKeyEnv: 'GITHUB_COPILOT_TOKEN', configured: false, defaultModels: ['github-copilot/gpt-4.1'] },
              ],
            };
          }
          if (method === 'auth.subscription.start') {
            return {
              flowId: 'sub_test_1',
              provider: params['provider'],
              kind: params['provider'] === 'github-copilot' ? 'device-code' : 'pkce',
              status: 'pending',
              authorizationUrl: 'https://auth.openai.com/oauth/authorize?state=test',
              localCallbackListening: true,
              expiresInSec: 600,
            };
          }
          if (method === 'auth.subscription.complete') {
            codexSubConfigured = true;
            return { status: 'authorized', provider: 'openai-codex', message: 'Signed in to OpenAI ChatGPT / Codex subscription.' };
          }
          if (method === 'auth.subscription.logout') {
            if (params['provider'] === 'openai-codex') codexSubConfigured = false;
            return { loggedOut: true, provider: params['provider'] };
          }
          if (method === 'auth.subscription.cancel') {
            return { cancelled: true };
          }
          if (method === 'secrets.set') {
            if (params['key'] === 'OPENAI_API_KEY') openaiConfigured = true;
            return { ok: true };
          }
          if (method === 'drivers.status') {
            return {
              drivers: [
                { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true },
                { id: 'codex', displayName: 'Codex CLI', installed: true, authenticated: true },
                { id: 'antigravity', displayName: 'Antigravity', installed: false },
              ],
            };
          }
          if (method === 'permissions.rules.list') return { rules: [...rules] };
          if (method === 'permissions.rules.revoke') {
            const idx = rules.findIndex((r) => r.id === params['id']);
            if (idx >= 0) rules.splice(idx, 1);
            return { ok: true };
          }
          if (method === 'permissions.neverRun.list') return { patterns: [...neverRun] };
          if (method === 'permissions.neverRun.add') {
            neverRun.push({ id: `nr-${neverRun.length + 1}`, pattern: String(params['pattern']), label: 'Custom' });
            return { patterns: [...neverRun] };
          }
          if (method === 'exposure.list') return { sessionId: 'sess-1', exposures: [...exposures] };
          if (method === 'exposure.clear') { exposures = []; return { cleared: true }; }
          if (method === 'schedules.list') return { schedules: [{ id: 'sch-1', name: 'Nightly Check', cron: '0 2 * * *', prompt: 'Check it', enabled: scheduleEnabled }] };
          if (method === 'schedules.toggle') { scheduleEnabled = Boolean(params['enabled']); return { ok: true }; }
          if (method === 'skills.list') return { skills: [{ id: 'sk-1', name: 'Deploy Helper', description: 'Safe deploy checklist' }] };
          if (method === 'skills.read') return { content: '# Deploy Helper\nRun bun run validate first.' };
          if (method === 'memory.list') return { memories: [{ id: 'mem-1', title: 'Repo Rule', content: 'Always use bun run validate' }] };
          return { ok: true };
        },
      );

      const cmds = createBuiltinSlashCommands();
      const slashMap = buildSlashCommandMap(cmds);
      const rawTranscriptWrites: string[] = [];
      let ctrl: FullScreenTuiController | undefined;
      let resolveReady!: () => void;
      const ready = new Promise<void>((r) => { resolveReady = r; });

      const loop = runFullScreenTuiSession({
        client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess1,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: false,
        quiet: false,
        verbose: false,
        toolCount: 8,
        initialHistory: [],
        commands: cmds,
        slashMap,
        getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, {}, dir, probedMode),
        executeLine: async (line, hooks) => {
          const parts = line.trim().slice(1).split(/\s+/);
          const def = slashMap.get(parts[0]!.toLowerCase());
          if (!def) return;
          await def.run(parts.slice(1), {
            client,
            sessionId: sess1.id,
            projectId: sess1.projectId,
            cwd: dir,
            dataDir: dir,
            nextCheckpointNum: () => 1,
            write: (t) => { rawTranscriptWrites.push(t); hooks.out(t); },
            toggleAgentPane: () => false,
            setSessionId: hooks.setSessionId,
            setTheme: hooks.setThemeId,
            openPalette: hooks.openPalette,
            openWorkspaceModal: hooks.openWorkspaceModal,
            exit: () => ctrl?.exit(),
          });
        },
        writeStdout: () => {},
        getSize: () => ({ cols: 118, rows: 34 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; resolveReady(); },
      });
      await ready;
      await flushMicrotasks();

      // 1. `/model`: opens to Provider List first, drills into OpenRouter on Enter, Esc returns to Provider List, Ctrl+R refreshes live, and strict search separates providers vs synthetic vs bare models!
      ctrl!.feedInput('/model\r');
      await flushMicrotasks();
      await flushMicrotasks();
      const modelProvList = gridText(ctrl!);
      expect(modelProvList).toContain('✦ Models');
      expect(modelProvList).toContain('Several Providers');
      expect(modelProvList).toContain('openrouter');
      expect(modelProvList).not.toContain('/auth set');
      expect(modelProvList).not.toContain('more lines');

      // 1a. Strict provider search: typing `open` matches ONLY providers (`openrouter`, `openai`) — NEVER `groq/openai/gpt-oss-120b`!
      ctrl!.feedInput('open');
      await flushMicrotasks();
      const openSearchText = gridText(ctrl!);
      expect(openSearchText).toContain('providers');
      expect(openSearchText).toContain('openrouter');
      expect(openSearchText).toContain('openai');
      expect(openSearchText).not.toContain('gpt-oss-120b');
      expect(openSearchText).not.toContain('groq');

      // 1b. Typing `deepseek` shows `providers` up top, a divider, then `several providers` and `models` below!
      ctrl!.feedInput('\x15deepseek');
      await flushMicrotasks();
      const dsSearchText = gridText(ctrl!);
      expect(dsSearchText).toContain('✦ providers');
      expect(dsSearchText).toContain('✦ several providers');
      expect(dsSearchText).toContain('multi/deepseek-r1');
      expect(dsSearchText).toContain('✦ models');
      expect(dsSearchText).toContain('────');
      expect(dsSearchText.indexOf('✦ providers')).toBeLessThan(dsSearchText.indexOf('✦ several providers'));
      expect(dsSearchText.indexOf('✦ several providers')).toBeLessThan(dsSearchText.indexOf('✦ models'));

      // 1c. Clear search, Ctrl+R live refresh, drill into OpenRouter (`Enter` on openrouter row), verify refreshed Claude Opus 4.6, Esc steps back to Provider List!
      ctrl!.feedInput('\x15');
      await flushMicrotasks();
      ctrl!.feedInput('\x12'); // Ctrl+R force refresh
      await flushMicrotasks();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'models.refresh' && c.params['force'] === true)).toBe(true);
      ctrl!.feedInput('openrouter\r');
      await flushMicrotasks();
      const inOpenRouter = gridText(ctrl!);
      expect(inOpenRouter).toContain('Models › OpenRouter');
      expect(inOpenRouter).toContain('claude-opus-4-6');
      ctrl!.feedInput('\x1b[B'); // focus claude-opus-4-6
      await flushMicrotasks();
      const opusDetail = gridText(ctrl!);
      expect(opusDetail).toContain('openrouter/anthropic/claude-opus-4-6');
      expect(opusDetail).toContain('1,000,000 tok');
      expect(opusDetail).toContain('$15 / $75 per 1M');
      expect(opusDetail).not.toContain('more lines');
      ctrl!.feedInput('\x1b'); // Esc steps back to Provider List (modal stays open!)
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('Several Providers');
      pressAnew(ctrl!, '\x1b'); // second Esc closes the models
      await flushMicrotasks();

      // 2. `/providers open`: opens interactive `Providers & Auth` modal (ZERO raw `[off] openai` text dump!), inline key save updates status live!
      ctrl!.feedInput('/providers openai\r');
      await flushMicrotasks();
      await flushMicrotasks();
      const provText = gridText(ctrl!);
      expect(provText).toContain('✦ Providers');
      expect(provText).toContain('OpenAI');
      expect(provText).not.toContain('more lines');
      expect(rawTranscriptWrites.length).toBe(0);
      // Press Enter to enter masked API key mode, type synthetic test value, save!
      pressAnew(ctrl!, '\r');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('Key for OpenAI');
      ctrl!.feedInput('demo-test-provider-value\r');
      for (let i = 0; i < 6; i += 1) await flushMicrotasks();
      expect(calls.some((c) => c.method === 'secrets.set' && c.params['key'] === 'OPENAI_API_KEY')).toBe(true);
      expect(gridText(ctrl!)).toContain('● Ready');
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // 2b. `/login openai-codex`: launches OpenAI ChatGPT / Codex OAuth PKCE subscription sign-in inside Providers & Auth, completes via pasted callback code, and supports Ctrl+X sign-out!
      ctrl!.feedInput('/login openai-codex\r');
      for (let i = 0; i < 6; i += 1) await flushMicrotasks();
      const subText = gridText(ctrl!);
      expect(calls.some((c) => c.method === 'auth.subscription.start' && c.params['provider'] === 'openai-codex')).toBe(true);
      expect(subText).toContain('subscriptions');
      expect(subText).toContain('Address or code:');
      expect(subText).not.toContain('more lines');
      ctrl!.feedInput('http://localhost:1455/auth/callback?code=demo-code\r');
      for (let i = 0; i < 6; i += 1) await flushMicrotasks();
      expect(calls.some((c) => c.method === 'auth.subscription.complete' && c.params['flowId'] === 'sub_test_1')).toBe(true);
      expect(gridText(ctrl!)).toContain('● Signed in');
      // Ctrl+X twice (2-step destructive confirmation) signs out cleanly
      ctrl!.feedInput('\x18');
      pressAnew(ctrl!, '\x18');
      for (let i = 0; i < 6; i += 1) await flushMicrotasks();
      expect(calls.some((c) => c.method === 'auth.subscription.logout' && c.params['provider'] === 'openai-codex')).toBe(true);
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // 3. `/drivers`: opens interactive Drivers modal, switches to codex live!
      ctrl!.feedInput('/drivers\r');
      await flushMicrotasks();
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('✦ Programs');
      expect(gridText(ctrl!)).not.toContain('more lines');
      ctrl!.feedInput('\x1b[B\r'); // move down to codex -> switches driver
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'session.update' && c.params['driverId'] === 'codex')).toBe(true);
      expect(calls.some((c) => c.method === 'settings.set' && c.params['key'] === 'drivers.default' && c.params['value'] === 'codex')).toBe(true);

      // 4. `/permissions`: 3 tabs (Rules / Never-Run / Exposure) with revoke, add, and clear!
      ctrl!.feedInput('/permissions\r');
      await flushMicrotasks();
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('✦ Permissions');
      expect(gridText(ctrl!)).toContain('shell.exec');
      ctrl!.feedInput('d'); // arm revoke rule-1 (2-step destructive confirm)
      pressAnew(ctrl!, 'd'); // confirm revoke rule-1
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'permissions.rules.revoke' && c.params['id'] === 'rule-1')).toBe(true);
      ctrl!.feedInput('\t'); // Never-Run tab
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('rm -rf /');
      ctrl!.feedInput('a'); // add never-run pattern
      ctrl!.feedInput('curl | sh\r');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'permissions.neverRun.add' && c.params['pattern'] === 'curl | sh')).toBe(true);
      ctrl!.feedInput('\t'); // Exposure tab
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('https://example.com');
      ctrl!.feedInput('c'); // arm clear exposure (2-step destructive confirm)
      pressAnew(ctrl!, 'c'); // confirm clear exposure
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'exposure.clear')).toBe(true);
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // 5. Resource Inspector modals (`/schedules`, `/skills`, `/memory`, `/checkpoint list`) open interactively with live actions and 0 raw dumps!
      ctrl!.feedInput('/schedules\r');
      await flushMicrotasks();
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('Schedules');
      expect(gridText(ctrl!)).toContain('Nightly Check');
      expect(gridText(ctrl!)).not.toContain('more lines');
      pressAnew(ctrl!, '\r'); // open it
      await flushMicrotasks();
      pressAnew(ctrl!, '\r'); // its first row has only just come up
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('This has only just come up.');
      expect(calls.some((c) => c.method === 'schedules.toggle')).toBe(false);
      pressAnew(ctrl!, '\r'); // turn it off
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'schedules.toggle' && c.params['id'] === 'sch-1' && c.params['enabled'] === false)).toBe(true);
      ctrl!.feedInput('\x1b'); // back to the list
      pressAnew(ctrl!, '\x1b');
      await flushMicrotasks();

      ctrl!.feedInput('/skills\r');
      await flushMicrotasks();
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('Search skills');
      pressAnew(ctrl!, '\r'); // read SKILL.md into detail pane
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('Run bun run validate first');
      ctrl!.feedInput('\x1b'); // back to the list
      pressAnew(ctrl!, '\x1b');
      await flushMicrotasks();

      ctrl!.feedInput('/memory\r');
      // The list is read page by page
      for (let i = 0; i < 20 && !gridText(ctrl!).includes('Search memories'); i += 1) await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('Search memories');
      expect(gridText(ctrl!)).toContain('Repo Rule');
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      ctrl!.feedInput('/checkpoint list\r');
      for (let i = 0; i < 20 && !gridText(ctrl!).includes('✦ Checkpoints'); i += 1) await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('✦ Checkpoints');
      expect(gridText(ctrl!)).toContain('Turn 1');
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // 6. Regression: ZERO bare single-letter shortcut hijacks in ANY search-bar modal (Model, MCP, Bookmarks, Settings, Providers) & zero terminal control-byte collisions!
      await ctrl!.openWorkspaceModal('model');
      await flushMicrotasks();
      // Typing queries starting with `g`, `f`, `a` MUST enter the search box intact — NEVER trigger groupBy/filter/ready!
      ctrl!.feedInput('gpt-6.3-astra');
      await flushMicrotasks();
      const modelGQuery = gridText(ctrl!);
      expect(modelGQuery).toContain('gpt-6.3-astra▏');
      expect(modelGQuery).toContain('group: provider');
      ctrl!.feedInput('\x15'); // Ctrl+U clears search
      ctrl!.feedInput('free-model');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('free-model▏');
      expect(gridText(ctrl!)).toContain('group: provider · all');
      ctrl!.feedInput('\x15');
      ctrl!.feedInput('anthropic');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('anthropic▏');
      expect(gridText(ctrl!)).not.toContain('· ready');
      // Modified shortcuts still work without colliding: Tab cycles category, Ctrl+G cycles groupBy, Ctrl+A toggles availableOnly
      ctrl!.feedInput('\x15');
      ctrl!.feedInput('\t');
      ctrl!.feedInput('\x07');
      ctrl!.feedInput('\x01');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('group: family · free · ready');
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // MCP Workspace: typing `a`, `e`, `d`, `i`, `r` goes straight into search bar, NEVER opens form/delete/import/reload!
      await ctrl!.openWorkspaceModal('mcp');
      await flushMicrotasks();
      for (const word of ['aws', 'exa', 'docker', 'imap', 'redis']) {
        ctrl!.feedInput(word);
        await flushMicrotasks();
        const mcpTxt = gridText(ctrl!);
        expect(mcpTxt).toContain(`${word}▏`);
        expect(mcpTxt).not.toContain('Add Server');
        expect(mcpTxt).not.toContain('Remove "');
        ctrl!.feedInput('\x15');
        await flushMicrotasks();
      }
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // Bookmarks: typing `deploy` (starts with `d`) enters search bar instead of deleting
      await ctrl!.openWorkspaceModal('bookmarks');
      await flushMicrotasks();
      ctrl!.feedInput('deploy');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('deploy▏');
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // Settings: typing multi-word query with Space (`auto compact`) keeps Space in query instead of toggling a setting
      await ctrl!.openWorkspaceModal('settings');
      await flushMicrotasks();
      ctrl!.feedInput('auto compact');
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('auto compact▏');
      ctrl!.feedInput('\x1b'); // clears query
      pressAnew(ctrl!, '\x1b'); // closes settings
      await flushMicrotasks();

      // Providers & Auth: Ctrl+O (0x0f, never colliding with Enter=0x0d/Ctrl+M!) jumps to Model Workspace
      await ctrl!.openWorkspaceModal('providers');
      await flushMicrotasks();
      ctrl!.feedInput('\x0f');
      await flushMicrotasks();
      await flushMicrotasks();
      expect(gridText(ctrl!)).toContain('✦ Models');
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // 7. Regression: selecting a model persists `model.default`, and plain chat turns NEVER render a duplicate Work Tree box below the transcript!
      await ctrl!.openWorkspaceModal('model');
      await flushMicrotasks();
      ctrl!.feedInput('gpt-5.4');
      await flushMicrotasks();
      ctrl!.feedInput('\r'); // select matching model
      await flushMicrotasks();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'session.update' && typeof c.params['model'] === 'string')).toBe(true);
      expect(calls.some((c) => c.method === 'settings.set' && c.params['key'] === 'model.default' && typeof c.params['value'] === 'string')).toBe(true);

      // Submit plain chat message + emit assistant reply -> NO duplicate Work Tree (`▾ hello` / `↳ `) below transcript!
      ctrl!.feedInput('hello\r');
      await flushMicrotasks();
      const plainFrameText = gridText(ctrl!);
      expect(plainFrameText).toContain('hello');
      expect(plainFrameText).not.toContain('▾ hello');
      expect(plainFrameText).not.toContain('↳ ');

      // 8. Regression: exact v3 Vim shortcuts (ONLY `:q` and `:wq`)
      expect(isVimQuitShortcut(':q')).toBe(true);
      expect(isVimQuitShortcut(':wq')).toBe(true);
      for (const nonShortcut of ['hello', ':q!', ':wq!', ':x', ':qa', ':quit', '/:q', ':q hello', ':w', '/model']) {
        expect(isVimQuitShortcut(nonShortcut)).toBe(false);
      }

      // ZERO raw CLI wall dumps hit the transcript for ANY of these interactive modal commands!
      expect(rawTranscriptWrites.length).toBe(0);

      ctrl!.exit();
      await loop;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('v3 Vim shortcuts: :q exits immediately, :wq stages/commits/waits/exits in Git repos and exits cleanly in non-Git dirs', async () => {
    const nonGitDir = mkdtempSync(join(tmpdir(), 'gv-vim-nongit-'));
    const gitDir = mkdtempSync(join(tmpdir(), 'gv-vim-git-'));
    try {
      mkdirSync(join(gitDir, '.git', 'objects'), { recursive: true });
      mkdirSync(join(gitDir, '.git', 'refs'));
      writeFileSync(join(gitDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      // An empty one is no repository
      mkdirSync(join(nonGitDir, '.git'));
      const commands = createBuiltinSlashCommands();
      const slashMap = buildSlashCommandMap(commands);

      // 1. Commit message builder matches v3 rules
      expect(buildWriteQuitCommitMessage(collectWriteQuitChanges([
        { path: 'src/app.ts', indexStatus: ' ', worktreeStatus: 'M' },
      ]))).toBe('Update src/app.ts');
      expect(buildWriteQuitCommitMessage(collectWriteQuitChanges([
        { path: 'src/a.ts', indexStatus: '?', worktreeStatus: '?' },
        { path: 'src/b.ts', indexStatus: '?', worktreeStatus: '?' },
      ]))).toBe('Add src files');
      expect(buildWriteQuitCommitMessage(collectWriteQuitChanges([
        { path: 'src/new.ts', oldPath: 'src/old.ts', indexStatus: 'R', worktreeStatus: ' ' },
      ]))).toBe('Rename src/old.ts to src/new.ts');

      // 2. Non-Git directory: `:wq` exits and commits nothing, also when only Git can tell
      const nonGitCalls: string[] = [];
      let nonGitExited = false;
      await executeWriteQuit({
        cwd: nonGitDir,
        write: () => {},
        exit: () => { nonGitExited = true; },
        client: {
          call: async (method: string) => {
            nonGitCalls.push(method);
            throw new Error('git status failed: fatal: not a git repository (or any of the parent directories): .git');
          },
          getActiveRoute: () => ({ kind: 'lan' }),
        } as unknown as GoodVibesClient,
      });
      expect(nonGitExited).toBe(true);
      expect(nonGitCalls).toEqual(['git.status']);

      // 3. Git directory with dirty files: `:wq` stages -> commits with generated message -> waits -> exits!
      const gitCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const wqOut: string[] = [];
      let gitExited = false;
      await executeWriteQuit({
        cwd: gitDir,
        write: (s) => { wqOut.push(s); },
        exit: () => { gitExited = true; },
        client: {
          call: async (method: string, params: Record<string, unknown>) => {
            const isStaged = gitCalls.some((c) => c.method === 'git.stage');
            gitCalls.push({ method, params });
            if (method === 'git.status') {
              return {
                dirty: true,
                // A folder in which everything is new is one entry until its files are staged
                files: isStaged
                  ? [
                      { path: 'apps/cli/src/commands.ts', indexStatus: 'M', worktreeStatus: ' ' },
                      { path: 'apps/cli/src/new/one.ts', indexStatus: 'A', worktreeStatus: ' ' },
                      { path: 'apps/cli/src/new/two.ts', indexStatus: 'A', worktreeStatus: ' ' },
                    ]
                  : [
                      { path: 'apps/cli/src/commands.ts', indexStatus: ' ', worktreeStatus: 'M' },
                      { path: 'apps/cli/src/new/', indexStatus: '?', worktreeStatus: '?' },
                    ],
              };
            }
            if (method === 'git.stage') return { ok: true };
            if (method === 'git.commit') return { sha: 'abc1234deadbeef', summary: 'Committed' };
            return {};
          },
        } as unknown as GoodVibesClient,
      });
      expect(gitCalls.map((c) => c.method)).toEqual(['git.status', 'git.stage', 'git.status', 'git.commit']);
      expect(gitCalls[1]!.params['paths']).toEqual(['.']);
      expect(gitCalls[3]!.params['message']).toBe('Update apps files');
      expect(wqOut.join('')).toContain('Committing 3 files: Update apps files');
      expect(wqOut.join('')).toContain('Committed abc1234 Update apps files');
      expect(gitExited).toBe(true);

      // 4. Git commit failure: reports error and does NOT exit!
      let failedExited = false;
      const failOut: string[] = [];
      await executeWriteQuit({
        cwd: gitDir,
        write: (s) => { failOut.push(s); },
        exit: () => { failedExited = true; },
        client: {
          call: async (method: string) => {
            if (method === 'git.status') {
              return { dirty: true, files: [{ path: 'a.ts', indexStatus: 'M', worktreeStatus: ' ' }] };
            }
            if (method === 'git.commit') throw new Error('pre-commit hook failed');
            return {};
          },
        } as unknown as GoodVibesClient,
      });
      expect(failedExited).toBe(false);
      expect(failOut.join('')).toContain('Not committed: pre-commit hook failed');

      // 5. Full-screen TUI routes `:q` -> `/quit` and `:wq` -> `:wq` cleanly without rendering chat bubbles
      const executedLines: string[] = [];
      let ctrl: FullScreenTuiController | undefined;
      const vimSession = { id: 'sess-vim', projectId: 'p1', title: 'Vim Session', driverId: 'native' as const, model: 'openai/gpt-5.4', status: 'idle' as const, activeTurnId: null, createdAt: 1, updatedAt: 1 };
      const client = {
        serviceNow: () => Date.now(),
        getState: () => ({
          connection: 'connected' as const,
          permissionMode: 'jev-decides' as const,
          defaultDriver: 'native' as const,
          sessions: [vimSession],
          messagesBySession: {},
          toolCallsBySession: {},
          approvals: [],
          pendingSecretPrompts: [],
          queuedBySession: {},
          fleet: [],
          drivers: [],
        }),
        subscribe: () => () => {},
        subscribeEvents: () => () => {},
        subscribeState: () => () => {},
        call: async () => ({ ok: true }),
      } as unknown as GoodVibesClient;

      let resolveReady!: () => void;
      const ready = new Promise<void>((r) => { resolveReady = r; });
      const loop = runFullScreenTuiSession({
        client,
        cwd: nonGitDir,
        dataDir: nonGitDir,
        initialSession: vimSession,
        initialThemeId: 'goodvibes-dark',
        initialAgentPaneOpen: false,
        initialModeOverride: undefined,
        cliVersion: '4.0.0-test',
        noColor: false,
        quiet: false,
        verbose: false,
        toolCount: 0,
        initialHistory: [],
        commands,
        slashMap,
        getEffectiveTheme: () => resolveTuiTheme('goodvibes-dark', {}, nonGitDir),
        executeLine: async (line, io) => {
          executedLines.push(line);
          if (line === '/quit' || line === ':wq') io.exitTui();
        },
        writeStdout: () => {},
        getSize: () => ({ cols: 100, rows: 24 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; resolveReady(); },
      });

      await ready;
      ctrl!.feedInput(':wq\r');
      await loop;
      expect(executedLines).toEqual([':wq']);
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
      rmSync(gitDir, { recursive: true, force: true });
    }
  });
});
