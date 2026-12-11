import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type DriverId,
  type EventEnvelope,
  type FleetNodeRecord,
  type PermissionMode,
  type SessionRecord,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace } from '@goodvibes/sandbox';
import {
  CORE_SLASH_COMMANDS,
  redactCommandLineForHistory,
  type SlashCommandContext,
  type SlashCommandDef,
} from '../commands.ts';
import { saveCliHistory } from '../tui-helpers.ts';
import {
  ComposerBuffer,
  createPasteBurstGuard,
  openExternalEditor,
  trackPasteFloodGuard,
} from './composer.ts';
import {
  TUI_SHORTCUTS_HELP_LINES,
  TerminalInputDecoder,
  TuiCompositor,
  type CompositorModalState,
  type CompositorSearchState,
  type TerminalEvent,
} from './compositor.ts';
import { filterPickerItems, type PickerItem } from './palette.ts';
import {
  renderMarkdownAnsi,
  renderToolCard,
  StreamingMarkdownRenderer,
} from './renderer.ts';
import { ansiBold, ansiWrap, getAllTuiThemes, type TuiThemePalette } from './themes.ts';

const MAX_TRANSCRIPT_LINES = 10_000;

const PARAMETERIZED_COMMANDS = new Set([
  'model', 'mode', 'driver', 'effort', 'rename', 'resume', 'theme', 'budget', 'handoff',
  'checkpoint', 'restore', 'worktree', 'pr', 'commit', 'push', 'mcp', 'plugin', 'schedule',
  'watch', 'trigger', 'workflow', 'memory', 'knowledge', 'browser', 'email', 'calendar',
  'voice', 'ha', 'bookmark', 'checkin', 'occasion', 'channel', 'ssh', 'cluster', 'remote',
  'gitlab', 'forgejo', 'linear', 'jira', 'op', 'secrets', 'contract', 'observe', 'skills',
  'templates', 'hooks', 'import-v3', 'module', 'queue', 'steer', 'permissions', 'never-run',
  'approve', 'deny', 'export', 'profile',
]);

export interface FullScreenTuiDeps {
  readonly client: GoodVibesClient;
  readonly cwd: string;
  readonly dataDir: string;
  readonly cliVersion: string;
  readonly initialSession: SessionRecord;
  readonly initialAgentPaneOpen: boolean;
  readonly initialThemeId: string;
  readonly initialModeOverride: PermissionMode | undefined;
  readonly noColor: boolean;
  readonly quiet: boolean;
  readonly verbose: boolean;
  readonly toolCount: number;
  readonly lastSessionId?: string | undefined;
  readonly initialHistory: readonly string[];
  readonly commands: readonly SlashCommandDef[];
  readonly slashMap: ReadonlyMap<string, SlashCommandDef>;
  readonly getEffectiveTheme: (themeId: string) => TuiThemePalette;
  readonly executeLine: (
    line: string,
    io: {
      readonly out: (s: string) => void;
      readonly errOut: (s: string) => void;
      readonly getSessionId: () => string;
      readonly setSessionId: (id: string) => void;
      readonly getThemeId: () => string;
      readonly setThemeId: (id: string) => void;
      readonly getModeOverride: () => PermissionMode | undefined;
      readonly setModeOverride: (m: PermissionMode | undefined) => void;
      readonly getAgentPaneOpen: () => boolean;
      readonly setAgentPaneOpen: (v: boolean) => void;
      readonly clearTranscript: () => void;
      readonly openPalette: () => Promise<void>;
      readonly exitTui: () => void;
    },
  ) => Promise<void>;
  readonly onInitialPrompt?: (() => Promise<void>) | undefined;
  readonly buildCmdContext?: (() => SlashCommandContext) | undefined;
}

/**
 * Run the full-screen double-buffered TUI compositor on an interactive TTY.
 * Preserves the GoodVibes vaporwave gradient splash on empty sessions, live streaming
 * Markdown transcript with scrollback & Ctrl+F search, multiline composer with bracketed
 * paste collapse + unbracketed burst guard + `$EDITOR`, and centered modal overlays.
 */
export async function runFullScreenTuiSession(deps: FullScreenTuiDeps): Promise<void> {
  const { client, cwd, dataDir, commands, slashMap } = deps;
  let activeSessionId = deps.initialSession.id;
  let themeId = deps.initialThemeId;
  let activeModeOverride = deps.initialModeOverride;
  let fleetPaneOpen = deps.initialAgentPaneOpen;
  let fleetNodes: FleetNodeRecord[] = [];
  let statusMessage: string | undefined;
  let statusClearTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingYoloConfirmUntil = 0;

  const liveHistory = [...deps.initialHistory];
  const composer = new ComposerBuffer(liveHistory);
  const decoder = new TerminalInputDecoder();
  const pasteGuard = createPasteBurstGuard();
  const compositor = new TuiCompositor((ansi) => {
    process.stdout.write(ansi);
  });

  const transcriptLines: string[] = [];
  let thinkingPartialLine = '';
  let streamedRawTurn = false;
  const activeTools = new Map<string, { label: string; startedAt: number }>();
  const getTheme = (): TuiThemePalette => deps.getEffectiveTheme(themeId);
  const mdStream = new StreamingMarkdownRenderer(getTheme);

  const sanitizeForTranscript = (raw: string): string =>
    // Allow SGR color sequences (\x1b[...m), strip cursor-move / erase-screen CSI and OSC sequences
    raw.replace(/\x1b(?:\[[0-9:;<=>?]*[ -/]*[@-ln-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, '');

  const appendTextToTranscript = (raw: string, isError = false): void => {
    const theme = getTheme();
    const normalized = sanitizeForTranscript(raw).replace(/\r\n?/g, '\n');
    const pieces = normalized.split('\n');
    // Drop trailing empty string from trailing \n so we don't double-blank every print
    if (pieces.length > 1 && pieces[pieces.length - 1] === '') pieces.pop();
    for (const piece of pieces) {
      transcriptLines.push(isError ? ansiWrap(theme.danger, piece) : piece);
    }
    if (transcriptLines.length > MAX_TRANSCRIPT_LINES) {
      transcriptLines.splice(0, transcriptLines.length - MAX_TRANSCRIPT_LINES);
    }
  };

  const appendStyledLines = (raw: string, styleLine: (line: string) => string): void => {
    const clean = sanitizeForTranscript(raw).replace(/\r\n?/g, '\n');
    const lines = clean.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    for (const line of lines) {
      transcriptLines.push(styleLine(line));
    }
    if (transcriptLines.length > MAX_TRANSCRIPT_LINES) {
      transcriptLines.splice(0, transcriptLines.length - MAX_TRANSCRIPT_LINES);
    }
  };

  // Hydrate transcript if resuming a session with existing messages
  const initialMessages = client.getState().messagesBySession[activeSessionId] ?? [];
  for (const m of initialMessages) {
    const theme = getTheme();
    if (m.role === 'user') {
      const userLines = m.content.replace(/\r\n?/g, '\n').split('\n');
      userLines.forEach((line, idx) => {
        const prefix = idx === 0 ? `${ansiWrap(theme.accent, '❯')} ` : '  ';
        appendTextToTranscript(`${prefix}${ansiBold(line, !deps.noColor)}`);
      });
    } else if (m.role === 'assistant' && m.content) {
      appendTextToTranscript(renderMarkdownAnsi(m.content, theme, Math.max(40, (process.stdout.columns ?? 100) - 4)));
    }
    appendTextToTranscript('');
  }

  let modal: CompositorModalState | null = null;
  let modalResolve: ((picked: PickerItem | null) => void) | null = null;
  let search: CompositorSearchState = { active: false, query: '', matchIndex: 0 };

  const setTransientStatus = (msg: string, ms = 4_000): void => {
    statusMessage = msg;
    if (statusClearTimer) clearTimeout(statusClearTimer);
    statusClearTimer = setTimeout(() => {
      statusMessage = undefined;
      renderNow();
    }, ms);
    (statusClearTimer as unknown as { unref?: () => void }).unref?.();
    renderNow();
  };

  const getActiveSession = (): SessionRecord =>
    client.getState().sessions.find((s) => s.id === activeSessionId) ?? deps.initialSession;

  const isTurnRunning = (): boolean => {
    const cur = getActiveSession();
    return cur.status === 'running' || cur.status === 'waiting_approval' || Boolean(cur.activeTurnId);
  };

  let closed = false;
  let spinnerInterval: ReturnType<typeof setInterval> | null = null;

  const syncSpinner = (): void => {
    const running = isTurnRunning();
    if (running && !spinnerInterval && !closed) {
      spinnerInterval = setInterval(() => {
        compositor.tickSpinner();
        renderNow();
      }, 100);
      (spinnerInterval as unknown as { unref?: () => void }).unref?.();
    } else if (!running && spinnerInterval) {
      clearInterval(spinnerInterval);
      spinnerInterval = null;
    }
  };

  const renderNow = (): void => {
    if (closed || !compositor.isActive()) return;
    const st = client.getState();
    const cur = getActiveSession();
    const pendingApproval = st.approvals.find((a) => a.sessionId === activeSessionId);
    const queued = st.queuedBySession[activeSessionId] ?? [];
    const theme = getTheme();
    const pendingPreview: string[] = [];
    if (thinkingPartialLine) {
      for (const seg of sanitizeForTranscript(thinkingPartialLine).replace(/\r\n?/g, '\n').split('\n')) {
        pendingPreview.push(ansiWrap(theme.muted, seg));
      }
    }
    for (const pending of mdStream.peekPendingLines()) {
      for (const seg of sanitizeForTranscript(pending).replace(/\r\n?/g, '\n').split('\n')) {
        pendingPreview.push(seg);
      }
    }
    const displayLines = pendingPreview.length > 0
      ? [...transcriptLines, ...pendingPreview]
      : transcriptLines;

    compositor.render({
      header: {
        driverId: cur.driverId,
        model: cur.model,
        permissionMode: activeModeOverride ?? st.permissionMode,
        gitBranch: cur.branchName,
        activeFleetCount: st.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length,
        pendingApprovals: st.approvals.filter((a) => a.sessionId === activeSessionId).length,
        queuedCount: queued.length,
        turnRunning: isTurnRunning(),
        statusMessage,
      },
      splash: {
        workingDir: cwd,
        model: cur.model ?? 'default',
        provider: cur.driverId,
        toolCount: deps.toolCount,
        lastSessionId: deps.lastSessionId,
        version: deps.cliVersion,
        noColor: deps.noColor,
      },
      transcriptLines: displayLines,
      composer,
      pendingApproval,
      queued,
      fleetPaneOpen,
      fleetNodes,
      modal,
      search,
      theme: getTheme(),
      noColor: deps.noColor,
    });
  };

  const openModalPicker = (opts: {
    readonly title: string;
    readonly items: readonly PickerItem[];
    readonly placeholder?: string | undefined;
  }): Promise<PickerItem | null> => {
    if (closed) return Promise.resolve(null);
    if (modalResolve) {
      const prev = modalResolve;
      modalResolve = null;
      prev(null);
    }
    return new Promise<PickerItem | null>((resolve) => {
      modal = {
        kind: 'picker',
        title: opts.title,
        placeholder: opts.placeholder,
        query: '',
        items: opts.items,
        selectedIndex: 0,
      };
      modalResolve = resolve;
      renderNow();
    });
  };

  const openShortcutsModal = (): void => {
    if (closed) return;
    if (modalResolve) {
      const prev = modalResolve;
      modalResolve = null;
      prev(null);
    }
    modal = {
      kind: 'shortcuts',
      title: 'GoodVibes Keyboard Shortcuts',
      query: '',
      items: [],
      selectedIndex: 0,
      bodyLines: TUI_SHORTCUTS_HELP_LINES,
    };
    renderNow();
  };

  const closeModal = (picked: PickerItem | null): void => {
    const resolver = modalResolve;
    modal = null;
    modalResolve = null;
    renderNow();
    resolver?.(picked);
  };

  const completeComposerToken = (): void => {
    const line = composer.getDisplayText();
    const cursor = composer.getCursor();
    const before = line.slice(0, cursor);
    const after = line.slice(cursor);

    const atMatch = /(?:^|\s)@([A-Za-z0-9._/-]*)$/.exec(before);
    if (atMatch) {
      const partial = atMatch[1] ?? '';
      try {
        const lastSlash = partial.lastIndexOf('/');
        const dirPart = lastSlash >= 0 ? partial.slice(0, lastSlash) : '';
        const basePart = lastSlash >= 0 ? partial.slice(lastSlash + 1) : partial;
        const scanDir = dirPart ? assertWithinWorkspace(cwd, dirPart) : cwd;
        const entries = readdirSync(scanDir)
          .filter((f) => !f.startsWith('.') && f !== 'node_modules' && f.startsWith(basePart))
          .slice(0, 25)
          .map((f) => {
            const fullEntry = join(scanDir, f);
            let isDir = false;
            try { isDir = lstatSync(fullEntry).isDirectory(); } catch { /* ignore */ }
            return `${dirPart ? `${dirPart}/` : ''}${f}${isDir ? '/' : ''}`;
          });
        if (entries.length === 1) {
          const nextBefore = `${before.slice(0, before.length - partial.length)}${entries[0]!}`;
          composer.setValue(`${nextBefore}${after}`, nextBefore.length);
          renderNow();
        } else if (entries.length > 1) {
          setTransientStatus(`Matches: ${entries.slice(0, 5).join(', ')}${entries.length > 5 ? '…' : ''}`);
        }
      } catch { /* ignore */ }
      return;
    }

    if (before.startsWith('/') && !before.includes(' ')) {
      const partial = before.slice(1).toLowerCase();
      const coreNames = commands.filter((c) => CORE_SLASH_COMMANDS.has(c.name)).map((c) => c.name);
      const allKeys = [...slashMap.keys()];
      const pool = partial.length === 0 ? coreNames : allKeys;
      const hits = pool.filter((k) => k.startsWith(partial));
      if (hits.length === 1) {
        const nextBefore = `/${hits[0]!} `;
        composer.setValue(`${nextBefore}${after}`, nextBefore.length);
        renderNow();
      } else if (hits.length > 1) {
        setTransientStatus(`Commands: ${hits.slice(0, 6).map((h) => `/${h}`).join(' ')}`);
      }
    }
  };

  let finishLoop: (() => void) | null = null;
  let lineChain: Promise<void> = Promise.resolve();

  const ioHooks = {
    out: (s: string) => {
      appendTextToTranscript(s, false);
      renderNow();
    },
    errOut: (s: string) => {
      appendTextToTranscript(s, true);
      renderNow();
    },
    getSessionId: () => activeSessionId,
    setSessionId: (id: string) => {
      activeSessionId = id;
      activeModeOverride = undefined;
      transcriptLines.length = 0;
      thinkingPartialLine = '';
      streamedRawTurn = false;
      activeTools.clear();
      mdStream.reset();
      compositor.scrollToBottom();
      const msgs = client.getState().messagesBySession[id] ?? [];
      const theme = getTheme();
      for (const m of msgs) {
        if (m.role === 'user') {
          const userLines = m.content.replace(/\r\n?/g, '\n').split('\n');
          userLines.forEach((line, idx) => {
            const prefix = idx === 0 ? `${ansiWrap(theme.accent, '❯')} ` : '  ';
            appendTextToTranscript(`${prefix}${ansiBold(line, !deps.noColor)}`);
          });
        } else if (m.role === 'assistant' && m.content) {
          appendTextToTranscript(renderMarkdownAnsi(m.content, theme, Math.max(40, (process.stdout.columns ?? 100) - 4)));
        }
        appendTextToTranscript('');
      }
      renderNow();
    },
    getThemeId: () => themeId,
    setThemeId: (id: string) => {
      themeId = id;
      renderNow();
    },
    getModeOverride: () => activeModeOverride,
    setModeOverride: (m: PermissionMode | undefined) => {
      activeModeOverride = m;
      renderNow();
    },
    getAgentPaneOpen: () => fleetPaneOpen,
    setAgentPaneOpen: (v: boolean) => {
      fleetPaneOpen = v;
      renderNow();
    },
    clearTranscript: () => {
      transcriptLines.length = 0;
      thinkingPartialLine = '';
      mdStream.reset();
      compositor.scrollToBottom();
      renderNow();
    },
    openPalette: async () => {
      await openCommandPalette();
    },
    exitTui: () => {
      finishLoop?.();
    },
  };

  const openCommandPalette = async (): Promise<void> => {
    const items: PickerItem[] = [
      { id: '__modal:model', label: 'Switch Model', category: 'Modal', detail: 'Choose from configured provider models' },
      { id: '__modal:driver', label: 'Switch Harness / Driver', category: 'Modal', detail: 'GoodVibes Native, Claude Code, Codex, OpenCode, Muse, ACP' },
      { id: '__modal:mode', label: 'Switch Permission Mode', category: 'Modal', detail: PERMISSION_MODES.join(' · ') },
      { id: '__modal:effort', label: 'Set Reasoning Effort', category: 'Modal', detail: REASONING_EFFORTS.join(' · ') },
      { id: '__modal:sessions', label: 'Switch Session / Branch', category: 'Modal', detail: 'Resume or switch active chat' },
      { id: '__modal:theme', label: 'Choose Terminal Theme', category: 'Modal', detail: 'Preview and persist theme' },
      { id: '__modal:modules', label: 'Toggle Opt-In Modules', category: 'Modal', detail: 'Enable or disable live modules' },
      { id: '__modal:diff', label: 'Inspect Git Diff & Status', category: 'Modal', detail: 'Working tree diff and status' },
      { id: '__modal:fleet', label: 'Toggle Fleet & Autonomy Cockpit', category: 'Modal', detail: 'Active subagents, harnesses, approvals' },
      { id: '__modal:shortcuts', label: 'Keyboard Shortcuts', category: 'Help', detail: 'View navigation and editing keys' },
      ...commands.map((c) => ({
        id: `cmd:${c.name}`,
        label: `/${c.name}`,
        category: c.category,
        detail: c.summary,
      })),
    ];

    const picked = await openModalPicker({
      title: 'GoodVibes Command Palette (Ctrl+K)',
      items,
      placeholder: 'Search actions, modals, or /commands...',
    });
    if (!picked) return;

    if (picked.id === '__modal:shortcuts') {
      openShortcutsModal();
      return;
    }
    if (picked.id === '__modal:model') {
      const cat = await client.call<{ providers: Array<{ id: string; configured: boolean; defaultModels: string[] }> }>('providers.list', {}).catch(() => ({ providers: [] }));
      const modelItems: PickerItem[] = [];
      for (const p of cat.providers) {
        for (const m of p.defaultModels.slice(0, 6)) {
          modelItems.push({ id: m, label: m, category: p.configured ? `${p.id} ✓` : p.id });
        }
      }
      const mPicked = await openModalPicker({ title: 'Switch Model', items: modelItems });
      if (mPicked) {
        await client.call('session.update', { sessionId: activeSessionId, model: mPicked.id });
        setTransientStatus(`Model set to "${mPicked.id}"`);
      }
      return;
    }
    if (picked.id === '__modal:driver') {
      const dPicked = await openModalPicker({
        title: 'Switch Session Harness / Driver',
        items: DRIVER_IDS.filter((id) => id !== 'antigravity').map((id) => ({
          id,
          label: id,
          category: 'Harness',
          detail: id === 'native' ? 'Default GoodVibes Native engine' : `External CLI harness (${id})`,
        })),
      });
      if (dPicked) {
        await client.call('session.update', { sessionId: activeSessionId, driverId: dPicked.id as DriverId });
        setTransientStatus(`Driver set to "${dPicked.id}"`);
      }
      return;
    }
    if (picked.id === '__modal:mode') {
      const modePicked = await openModalPicker({
        title: 'Switch Permission Mode',
        items: PERMISSION_MODES.map((m) => ({
          id: m,
          label: m,
          category: 'Mode',
          detail: m === 'yolo' ? 'Skips confirmations (never-run still enforced)' : m === 'jev-decides' ? 'System One decision model' : m,
        })),
      });
      if (modePicked) {
        const nextMode = modePicked.id as PermissionMode;
        if (nextMode === 'yolo') {
          const confirm = await openModalPicker({
            title: 'Confirm YOLO Mode (never-run still enforced)',
            items: [
              { id: 'cancel', label: 'Cancel — keep current mode', category: 'Safe' },
              { id: 'confirm', label: 'Enable YOLO mode', category: 'Confirm' },
            ],
          });
          if (!confirm || confirm.id !== 'confirm') {
            setTransientStatus('Cancelled YOLO mode switch');
            return;
          }
        }
        if (activeModeOverride !== undefined) {
          activeModeOverride = nextMode;
          await client.call('session.setOverrides', { sessionId: activeSessionId, permissionMode: nextMode });
        } else {
          await client.call('permissions.setMode', { mode: nextMode });
        }
        setTransientStatus(`Permission mode set to "${nextMode}"`);
      }
      return;
    }
    if (picked.id === '__modal:effort') {
      const effPicked = await openModalPicker({
        title: 'Set Reasoning Effort',
        items: REASONING_EFFORTS.map((e) => ({ id: e, label: e, category: 'Effort' })),
      });
      if (effPicked) {
        await client.call('settings.set', { key: 'model.reasoningEffort', value: effPicked.id });
        setTransientStatus(`Reasoning effort set to "${effPicked.id}"`);
      }
      return;
    }
    if (picked.id === '__modal:sessions') {
      const sessions = client.getState().sessions;
      const sPicked = await openModalPicker({
        title: 'Switch Session / Branch',
        items: sessions.map((s) => ({ id: s.id, label: s.title, category: s.driverId, detail: `${s.id} (${s.status})` })),
      });
      if (sPicked) {
        await client.loadSessionDetail(sPicked.id);
        activeModeOverride = undefined;
        ioHooks.setSessionId(sPicked.id);
        setTransientStatus(`Switched to "${sPicked.label}"`);
      }
      return;
    }
    if (picked.id === '__modal:theme') {
      const tPicked = await openModalPicker({
        title: 'Choose Terminal Theme',
        items: getAllTuiThemes(dataDir).map((t) => ({ id: t.id, label: t.name, category: 'Theme', detail: t.id })),
      });
      if (tPicked) {
        themeId = tPicked.id;
        await client.call('settings.set', { key: 'display.theme', value: tPicked.id }).catch(() => {});
        setTransientStatus(`Theme set to "${tPicked.id}"`);
      }
      return;
    }
    if (picked.id === '__modal:modules') {
      const modRes = await client.call<{ modules: Array<{ id: string; name: string; enabled: boolean; builtIn: boolean }> }>('modules.list', {});
      const mPicked = await openModalPicker({
        title: 'Toggle Opt-In Module',
        items: modRes.modules.filter((m) => !m.builtIn).map((m) => ({
          id: m.id,
          label: `${m.enabled ? '[on ]' : '[off]'} ${m.name}`,
          category: 'Module',
          detail: m.id,
        })),
      });
      if (mPicked) {
        const targetMod = modRes.modules.find((m) => m.id === mPicked.id);
        if (targetMod) {
          await client.call('modules.setEnabled', { moduleId: targetMod.id, enabled: !targetMod.enabled });
          setTransientStatus(`${targetMod.enabled ? 'Disabled' : 'Enabled'} module "${targetMod.id}"`);
        }
      }
      return;
    }
    if (picked.id === '__modal:fleet') {
      fleetPaneOpen = !fleetPaneOpen;
      if (fleetPaneOpen) {
        const f = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {}).catch(() => ({ nodes: [] }));
        fleetNodes = f.nodes;
      }
      renderNow();
      return;
    }
    if (picked.id === '__modal:diff') {
      lineChain = lineChain.then(() => deps.executeLine('/diff', ioHooks));
      return;
    }
    if (picked.id.startsWith('cmd:')) {
      const cmdName = picked.id.slice(4);
      if (PARAMETERIZED_COMMANDS.has(cmdName)) {
        composer.setValue(`/${cmdName} `);
        renderNow();
      } else {
        lineChain = lineChain.then(() => deps.executeLine(`/${cmdName}`, ioHooks));
      }
    }
  };

  const openHistorySearch = async (): Promise<void> => {
    const picked = await openModalPicker({
      title: 'Reverse History Search (Ctrl+R)',
      items: liveHistory.slice(0, 100).map((h, i) => ({ id: String(i), label: h, category: 'History' })),
      placeholder: 'Search previous prompts & commands...',
    });
    if (picked) {
      composer.setValue(picked.label);
      renderNow();
    }
  };

  const submitComposer = (): void => {
    const expanded = composer.getExpandedText();
    const trimmed = expanded.trim();
    composer.clear();
    if (!trimmed) {
      renderNow();
      return;
    }
    const cleanHist = redactCommandLineForHistory(trimmed, slashMap);
    liveHistory.unshift(cleanHist);
    if (liveHistory.length > 500) liveHistory.length = 500;
    composer.setHistory(liveHistory);
    compositor.scrollToBottom();
    if (!trimmed.startsWith('/') && !trimmed.startsWith('!')) {
      const theme = getTheme();
      const userLines = trimmed.replace(/\r\n?/g, '\n').split('\n');
      userLines.forEach((line, idx) => {
        const prefix = idx === 0 ? `${ansiWrap(theme.accent, '❯')} ` : '  ';
        appendTextToTranscript(`${prefix}${ansiBold(line, !deps.noColor)}`);
      });
    }
    renderNow();
    lineChain = lineChain.then(() => deps.executeLine(trimmed, ioHooks));
  };

  const resolvingApprovalIds = new Set<string>();

  const handleTerminalEvent = (ev: TerminalEvent): void => {
    if (closed) return;

    if (ev.kind === 'mouse_wheel') {
      if (!modal) {
        compositor.scrollBy(ev.direction === 'up' ? 3 : -3);
        renderNow();
      }
      return;
    }

    if (ev.kind === 'paste') {
      if (modal?.kind === 'picker') {
        modal = { ...modal, query: modal.query + ev.text.replace(/[\r\n]+/g, ' '), selectedIndex: 0 };
        renderNow();
        return;
      }
      if (modal) return;
      if (search.active) {
        search = { ...search, query: search.query + ev.text.replace(/[\r\n]+/g, ' '), matchIndex: 0 };
        renderNow();
        return;
      }
      composer.insertPaste(ev.text);
      renderNow();
      return;
    }

    // 1. Active Modal takes priority
    if (modal) {
      if (ev.name === 'escape' || (ev.ctrl && ev.name === 'c')) {
        closeModal(null);
        return;
      }
      if (modal.kind === 'shortcuts') {
        if (ev.name === 'return' || ev.char === '?' || ev.char === 'q') closeModal(null);
        return;
      }
      const filtered = filterPickerItems(modal.items, modal.query);
      if (ev.name === 'up' || (ev.ctrl && ev.name === 'p')) {
        const nextIdx = filtered.length > 0 ? (modal.selectedIndex - 1 + filtered.length) % filtered.length : 0;
        modal = { ...modal, selectedIndex: nextIdx };
        renderNow();
      } else if (ev.name === 'down' || (ev.ctrl && ev.name === 'n')) {
        const nextIdx = filtered.length > 0 ? (modal.selectedIndex + 1) % filtered.length : 0;
        modal = { ...modal, selectedIndex: nextIdx };
        renderNow();
      } else if (ev.name === 'return') {
        closeModal(filtered[modal.selectedIndex] ?? null);
      } else if (ev.name === 'backspace') {
        modal = { ...modal, query: modal.query.slice(0, -1), selectedIndex: 0 };
        renderNow();
      } else if (ev.ctrl && ev.name === 'u') {
        modal = { ...modal, query: '', selectedIndex: 0 };
        renderNow();
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        modal = { ...modal, query: modal.query + ev.char, selectedIndex: 0 };
        renderNow();
      }
      return;
    }

    // 2. Active In-Transcript Search (Ctrl+F)
    if (search.active) {
      if (ev.name === 'escape' || (ev.ctrl && (ev.name === 'f' || ev.name === 'c'))) {
        search = { active: false, query: '', matchIndex: 0 };
        renderNow();
      } else if (ev.name === 'return') {
        search = { ...search, matchIndex: search.matchIndex + (ev.shift ? -1 : 1) };
        renderNow();
      } else if (ev.name === 'backspace') {
        search = { ...search, query: search.query.slice(0, -1), matchIndex: 0 };
        renderNow();
      } else if (ev.ctrl && ev.name === 'u') {
        search = { ...search, query: '', matchIndex: 0 };
        renderNow();
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        search = { ...search, query: search.query + ev.char, matchIndex: 0 };
        renderNow();
      }
      return;
    }

    // 3. Global Shortcuts
    if (ev.ctrl && ev.name === 'c') {
      if (isTurnRunning()) {
        void client.call('turn.cancel', { sessionId: activeSessionId }).catch(() => {});
        setTransientStatus('Cancelled active turn');
      } else if (!composer.isEmpty()) {
        composer.clear();
        renderNow();
      } else {
        finishLoop?.();
      }
      return;
    }
    if (ev.ctrl && ev.name === 'd' && composer.isEmpty()) {
      finishLoop?.();
      return;
    }
    if (ev.name === 'escape') {
      if (isTurnRunning()) {
        void client.call('turn.cancel', { sessionId: activeSessionId }).catch(() => {});
        setTransientStatus('Cancelled active turn');
      } else if (fleetPaneOpen) {
        fleetPaneOpen = false;
        renderNow();
      } else if (!composer.isEmpty()) {
        composer.clear();
        renderNow();
      }
      return;
    }
    if (ev.ctrl && (ev.name === 'k' || ev.name === 'p')) {
      void openCommandPalette().catch((err) => setTransientStatus(`Palette error: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    if (ev.ctrl && ev.name === 'r') {
      void openHistorySearch().catch((err) => setTransientStatus(`History error: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    if (ev.ctrl && ev.name === 'f') {
      search = { active: true, query: '', matchIndex: 0 };
      renderNow();
      return;
    }
    if ((ev.ctrl && ev.name === 'o') || ev.name === 'f2') {
      fleetPaneOpen = !fleetPaneOpen;
      if (fleetPaneOpen) {
        void client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {}).then((f) => {
          fleetNodes = f.nodes;
          renderNow();
        }).catch(() => renderNow());
      } else {
        renderNow();
      }
      return;
    }
    if (ev.name === 'tab' && ev.shift) {
      const curMode = activeModeOverride ?? client.getState().permissionMode;
      const nextIdx = (PERMISSION_MODES.indexOf(curMode) + 1) % PERMISSION_MODES.length;
      const nextMode = PERMISSION_MODES[nextIdx]!;
      if (nextMode === 'yolo' && Date.now() > pendingYoloConfirmUntil) {
        pendingYoloConfirmUntil = Date.now() + 5_000;
        setTransientStatus('Press Shift+Tab again within 5s to confirm YOLO mode', 5_000);
        return;
      }
      pendingYoloConfirmUntil = 0;
      const apply = activeModeOverride !== undefined
        ? client.call('session.setOverrides', { sessionId: activeSessionId, permissionMode: nextMode }).then(() => { activeModeOverride = nextMode; })
        : client.call('permissions.setMode', { mode: nextMode }).then(() => {});
      void apply.then(() => setTransientStatus(`Mode: ${nextMode}`)).catch((err) => setTransientStatus(err instanceof Error ? err.message : String(err)));
      return;
    }
    if (ev.ctrl && ev.name === 'g') {
      // External $VISUAL / $EDITOR handoff with full signal & terminal restoration
      process.off('SIGINT', onSigint);
      process.stdin.off('data', onStdinData);
      let edited: ReturnType<typeof openExternalEditor> = { ok: false, text: composer.getExpandedText() };
      try {
        if (process.stdin.isTTY) {
          try { process.stdin.setRawMode(false); } catch { /* ignore */ }
        }
        compositor.leave();
        edited = openExternalEditor(composer.getExpandedText());
      } finally {
        compositor.enter();
        if (process.stdin.isTTY) {
          try { process.stdin.setRawMode(true); } catch { /* ignore */ }
        }
        process.stdin.on('data', onStdinData);
        process.on('SIGINT', onSigint);
      }
      if (edited.ok) {
        composer.setValue(edited.text);
        setTransientStatus('Loaded edited prompt from $EDITOR');
      } else if (edited.error) {
        setTransientStatus(edited.error);
      }
      compositor.invalidate();
      renderNow();
      return;
    }

    // Scrollback navigation
    if (ev.name === 'pageup' || (ev.alt && ev.name === 'up')) {
      compositor.scrollBy(Math.max(4, Math.floor((process.stdout.rows ?? 30) / 2)));
      renderNow();
      return;
    }
    if (ev.name === 'pagedown' || (ev.alt && ev.name === 'down')) {
      compositor.scrollBy(-Math.max(4, Math.floor((process.stdout.rows ?? 30) / 2)));
      renderNow();
      return;
    }
    if ((ev.name === 'end' && composer.isEmpty()) || (ev.ctrl && ev.name === 'end')) {
      compositor.scrollToBottom();
      renderNow();
      return;
    }
    if (ev.ctrl && ev.name === 'home') {
      compositor.scrollToTop();
      renderNow();
      return;
    }

    // Instant single-key approval resolution when composer is empty
    const pendingApproval = client.getState().approvals.find(
      (a) => a.sessionId === activeSessionId && !resolvingApprovalIds.has(a.id),
    );
    const lowerChar = (ev.char ?? '').toLowerCase();
    if (pendingApproval && composer.isEmpty() && !ev.ctrl && !ev.alt && ['y', 'a', 'w', 'n'].includes(lowerChar)) {
      resolvingApprovalIds.add(pendingApproval.id);
      void client.call('approval.resolve', {
        approvalId: pendingApproval.id,
        approved: lowerChar !== 'n',
        scope: lowerChar === 'a' ? 'session' : lowerChar === 'w' ? 'workspace' : 'once',
      }).then(() => {
        setTransientStatus(`Approval ${lowerChar === 'n' ? 'denied' : 'approved'}`);
      }).catch((err) => {
        setTransientStatus(`Approval error: ${err instanceof Error ? err.message : String(err)}`);
      }).finally(() => {
        resolvingApprovalIds.delete(pendingApproval.id);
      });
      return;
    }

    // Shortcuts modal on `?` when composer empty
    if (ev.char === '?' && composer.isEmpty() && !ev.ctrl && !ev.alt) {
      openShortcutsModal();
      return;
    }

    // 4. Multiline Composer editing keys
    if (ev.name === 'return' && (ev.shift || ev.alt)) {
      composer.insertNewline();
      renderNow();
      return;
    }
    if (ev.ctrl && ev.name === 'j') {
      composer.insertNewline();
      renderNow();
      return;
    }
    if (ev.name === 'return') {
      // Unbracketed paste burst guard: rapid Enter bursts insert newline instead of firing N turns
      const guardRes = trackPasteFloodGuard(pasteGuard, Date.now());
      if (!guardRes.dispatch) {
        composer.insertNewline();
        if (guardRes.showHintNow) {
          setTransientStatus('Paste burst detected: inserting newlines instead of sending');
        }
        renderNow();
        return;
      }
      submitComposer();
      return;
    }
    if (ev.name === 'tab') {
      completeComposerToken();
      return;
    }
    if (ev.name === 'backspace') { composer.backspace(); renderNow(); return; }
    if (ev.name === 'delete') { composer.deleteForward(); renderNow(); return; }
    if (ev.ctrl && ev.name === 'w') { composer.deleteWordBack(); renderNow(); return; }
    if (ev.ctrl && ev.name === 'u') { composer.killToLineStart(); renderNow(); return; }
    if (ev.ctrl && ev.name === 'a') { composer.moveLineStart(); renderNow(); return; }
    if (ev.ctrl && ev.name === 'e') { composer.moveLineEnd(); renderNow(); return; }
    if (ev.ctrl && ev.name === 'z') { composer.undo(); renderNow(); return; }
    if (ev.ctrl && ev.name === 'y') { composer.redo(); renderNow(); return; }
    if (ev.name === 'home') { composer.moveLineStart(); renderNow(); return; }
    if (ev.name === 'end') { composer.moveLineEnd(); renderNow(); return; }
    if (ev.name === 'left' && (ev.alt || ev.ctrl)) { composer.moveWordLeft(); renderNow(); return; }
    if (ev.name === 'right' && (ev.alt || ev.ctrl)) { composer.moveWordRight(); renderNow(); return; }
    if (ev.alt && ev.name === 'b') { composer.moveWordLeft(); renderNow(); return; }
    if (ev.alt && ev.name === 'f') { composer.moveWordRight(); renderNow(); return; }
    if (ev.name === 'left') { composer.moveLeft(); renderNow(); return; }
    if (ev.name === 'right') { composer.moveRight(); renderNow(); return; }
    if (ev.name === 'up') { composer.moveUpOrHistory(); renderNow(); return; }
    if (ev.name === 'down') { composer.moveDownOrHistory(); renderNow(); return; }
    if (ev.char && !ev.ctrl && !ev.alt) {
      composer.insert(ev.char);
      renderNow();
    }
  };

  // Subscribe to daemon stream events and update transcript live
  const unsubEvents = client.subscribeEvents((env: EventEnvelope) => {
    if (env.sessionId && env.sessionId !== activeSessionId) {
      syncSpinner();
      renderNow();
      return;
    }
    const theme = getTheme();
    const flushThinkingLine = (): void => {
      if (!thinkingPartialLine) return;
      appendStyledLines(thinkingPartialLine, (line) => ansiWrap(theme.muted, line));
      thinkingPartialLine = '';
    };
    if (env.event.type === 'turn.started') {
      activeTools.clear();
      streamedRawTurn = false;
      thinkingPartialLine = '';
      mdStream.reset();
    } else if (env.event.type === 'turn.thinking_delta') {
      if (deps.verbose) {
        thinkingPartialLine += env.event.delta.replace(/\r\n?/g, '\n');
        const nl = thinkingPartialLine.lastIndexOf('\n');
        if (nl >= 0) {
          appendStyledLines(thinkingPartialLine.slice(0, nl), (line) => ansiWrap(theme.muted, line));
          thinkingPartialLine = thinkingPartialLine.slice(nl + 1);
        }
      }
    } else if (env.event.type === 'turn.delta') {
      flushThinkingLine();
      streamedRawTurn = true;
      const rendered = mdStream.push(env.event.delta);
      if (rendered) {
        appendTextToTranscript(rendered);
      }
    } else if (env.event.type === 'turn.tool_call') {
      flushThinkingLine();
      const flushed = mdStream.flush();
      if (flushed) appendTextToTranscript(flushed);
      activeTools.set(env.event.tool.callId, { label: env.event.tool.label, startedAt: env.event.tool.startedAt });
      appendTextToTranscript(renderToolCard(env.event.tool, theme));
    } else if (env.event.type === 'turn.tool_result') {
      const prev = activeTools.get(env.event.callId);
      activeTools.delete(env.event.callId);
      appendTextToTranscript(renderToolCard({
        callId: env.event.callId,
        toolName: env.event.callId,
        label: prev?.label ?? env.event.callId,
        status: env.event.status,
        detail: env.event.detail,
        error: env.event.error,
        startedAt: prev?.startedAt ?? env.event.finishedAt,
        finishedAt: env.event.finishedAt,
      }, theme));
    } else if (env.event.type === 'turn.usage') {
      if (!deps.quiet) {
        const u = env.event.usage;
        appendTextToTranscript(
          ansiWrap(theme.muted, `[usage: ${u.inputTokens} in / ${u.outputTokens} out${u.costUsd !== undefined ? ` · $${u.costUsd.toFixed(4)}` : ''}]`),
        );
      }
    } else if (env.event.type === 'turn.completed') {
      flushThinkingLine();
      activeTools.clear();
      if (streamedRawTurn) {
        const tail = mdStream.flush();
        if (tail) appendTextToTranscript(tail);
      } else if (env.event.content) {
        appendTextToTranscript(renderMarkdownAnsi(env.event.content, theme, Math.max(40, (process.stdout.columns ?? 100) - 4)));
      }
      appendTextToTranscript('');
      streamedRawTurn = false;
      mdStream.reset();
    } else if (env.event.type === 'turn.cancelled') {
      flushThinkingLine();
      activeTools.clear();
      streamedRawTurn = false;
      mdStream.reset();
      appendTextToTranscript(ansiWrap(theme.warning, '[Turn cancelled]'));
    } else if (env.event.type === 'turn.failed') {
      flushThinkingLine();
      activeTools.clear();
      streamedRawTurn = false;
      mdStream.reset();
      appendTextToTranscript(`Error: ${env.event.error}`, true);
    }
    syncSpinner();
    renderNow();
  });

  const unsubState = client.subscribeState(() => {
    syncSpinner();
    renderNow();
  });

  if (fleetPaneOpen) {
    const f = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {}).catch(() => ({ nodes: [] }));
    fleetNodes = f.nodes;
  }

  const onStdinData = (buf: Buffer | string): void => {
    const chunk = typeof buf === 'string' ? buf : buf.toString('utf8');
    for (const ev of decoder.feed(chunk)) {
      handleTerminalEvent(ev);
    }
  };

  const onResize = (): void => {
    compositor.invalidate();
    renderNow();
  };

  const onSigint = (): void => {
    if (isTurnRunning()) {
      void client.call('turn.cancel', { sessionId: activeSessionId }).catch(() => {});
      setTransientStatus('Cancelled active turn');
    } else {
      finishLoop?.();
    }
  };
  const onSigterm = (): void => { finishLoop?.(); };

  await new Promise<void>((resolveLoop) => {
    finishLoop = (): void => {
      if (closed) return;
      closed = true;
      resolveLoop();
    };

    compositor.enter();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();
    process.stdin.on('data', onStdinData);
    process.stdout.on('resize', onResize);
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);

    syncSpinner();
    renderNow();

    if (deps.onInitialPrompt) {
      void deps.onInitialPrompt().catch((err) => {
        appendTextToTranscript(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
        renderNow();
      });
    }
  }).finally(async () => {
    closed = true;
    if (modalResolve) {
      const resolvePendingModal = modalResolve;
      modal = null;
      modalResolve = null;
      resolvePendingModal(null);
    }
    if (spinnerInterval) { clearInterval(spinnerInterval); spinnerInterval = null; }
    if (statusClearTimer) { clearTimeout(statusClearTimer); statusClearTimer = null; }
    unsubEvents();
    unsubState();
    process.stdin.off('data', onStdinData);
    process.stdout.off('resize', onResize);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    if (process.stdin.isTTY) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
    }
    process.stdin.pause();
    compositor.leave();
    try { saveCliHistory(dataDir, liveHistory, slashMap); } catch { /* ignore */ }
    await lineChain.catch(() => {});
  });
}
