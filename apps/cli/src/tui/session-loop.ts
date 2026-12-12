import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  AUTONOMY_LEVELS,
  autonomyLevelToPermissionMode,
  DRIVER_IDS,
  PERMISSION_MODES,
  permissionModeToAutonomyLevel,
  REASONING_EFFORTS,
  type AutonomyLevel,
  type DriverId,
  type EventEnvelope,
  type PermissionMode,
  type SessionRecord,
} from '@goodvibes/contracts';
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
  type ScreenFrame,
  type TerminalEvent,
} from './compositor.ts';
import { emitToolResultImages, type InlineImagePayload } from './inline-images.ts';
import { KeybindingsManager } from './keybindings.ts';
import {
  buildBookmarksModal,
  buildChangesModal,
  buildCompactionModal,
  buildContextInspectorModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
  buildOnboardingWizardModal,
  buildSteerMessageFromReviewComments,
  filterBookmarks,
  groupModelCatalog,
  ONBOARDING_TOPICS,
  type ChangedFileEntry,
  type ChangesViewScope,
  type CompactionHistoryEntry,
  type McpWorkspaceServerEntry,
  type ModelCatalogEntry,
  type ModelCategoryFilter,
  type ModelGroupBy,
  type OnboardingField,
  type OnboardingTopic,
} from './modals.ts';
import { filterPickerItems, type PickerItem } from './palette.ts';
import { probeTerminalPalette, type TerminalPalette } from './palette-probe.ts';
import {
  renderMarkdownAnsi,
  StreamingMarkdownRenderer,
} from './renderer.ts';
import { BookmarkStore, copyToClipboard, SelectionManager } from './selection-clipboard.ts';
import { computeSemanticDiff } from './semantic-diff.ts';
import { SyntaxHighlighter } from './syntax-highlighter.ts';
import { ansiBold, ansiWrap, getAllTuiThemes, isLightTuiTheme, type TuiThemePalette } from './themes.ts';
import {
  paintWorkTree,
  WorkTreeFocusController,
  WorkTreeFoldStore,
  type LaneEvent,
  type PaintedWorkTree,
} from './work-tree.ts';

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

export type WorkspaceModalKind = 'context' | 'compaction' | 'changes' | 'bookmarks' | 'mcp' | 'model' | 'setup';

type ActiveWorkspaceModal =
  | {
      readonly kind: 'context';
      scrollBack: number;
    }
  | {
      readonly kind: 'compaction';
      entries: readonly CompactionHistoryEntry[];
      selectedIndex: number;
    }
  | {
      readonly kind: 'changes';
      scope: ChangesViewScope;
      files: ChangedFileEntry[];
      selectedIndex: number;
      commentMode: boolean;
      commentDraft: string;
      comments: Array<{ readonly path: string; readonly comment: string }>;
    }
  | {
      readonly kind: 'bookmarks';
      query: string;
      selectedIndex: number;
    }
  | {
      readonly kind: 'mcp';
      mode: 'browse' | 'form';
      servers: McpWorkspaceServerEntry[];
      query: string;
      selectedIndex: number;
      confirmRemoveId?: string | undefined;
      formField: 0 | 1 | 2 | 3;
      form: { name: string; scope: 'project' | 'global'; transport: 'stdio' | 'http' | 'sse'; target: string };
    }
  | {
      readonly kind: 'model';
      models: readonly ModelCatalogEntry[];
      query: string;
      categoryFilter: ModelCategoryFilter;
      availableOnly: boolean;
      groupBy: ModelGroupBy;
      selectedIndex: number;
    }
  | {
      readonly kind: 'setup';
      topicIndex: number;
      selectedIndex: number;
      fieldsByTopic: Record<OnboardingTopic, OnboardingField[]>;
    };

type TranscriptBlock =
  | { readonly kind: 'lines'; readonly lines: readonly string[]; readonly streamSegmentId?: number | undefined }
  | { readonly kind: 'markdown'; readonly source: string; readonly streamSegmentId?: number | undefined };

export interface FullScreenTuiController {
  readonly getLastFrame: () => ScreenFrame | null;
  readonly feedInput: (raw: string) => void;
  readonly openWorkspaceModal: (kind: WorkspaceModalKind) => Promise<void>;
  readonly exit: () => void;
}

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
  readonly getEffectiveTheme: (themeId: string, probedMode?: 'light' | 'dark') => TuiThemePalette;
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
      readonly openWorkspaceModal: (kind: WorkspaceModalKind) => Promise<void>;
      readonly exitTui: () => void;
    },
  ) => Promise<void>;
  readonly onInitialPrompt?: (() => Promise<void>) | undefined;
  readonly buildCmdContext?: (() => SlashCommandContext) | undefined;
  /** Optional testable I/O hooks (defaulting to `process.stdout`/`process.stdin`). */
  readonly writeStdout?: ((ansi: string) => void) | undefined;
  readonly getSize?: (() => { readonly cols: number; readonly rows: number }) | undefined;
  readonly subscribeStdin?: ((listener: (chunk: string) => void) => () => void) | undefined;
  readonly paletteProbeTimeoutMs?: number | undefined;
  readonly onReadyController?: ((ctrl: FullScreenTuiController) => void) | undefined;
}

const SAFE_OSC8_RE = /^\x1b\]8;;(?:https?:\/\/[^\x00-\x1f\x7f\s]+|file:\/\/[^\x00-\x1f\x7f\s]+|mailto:[^\x00-\x1f\x7f\s]+)?(?:\x07|\x1b\\)$/;

/**
 * Strip cursor-move / erase-screen CSI and unsafe OSC/APC/DCS sequences while preserving
 * SGR colors (`\x1b[...m`) and validated OSC 8 hyperlinks (`\x1b]8;;https?://...\x1b\\`).
 */
export function sanitizeTranscriptAnsi(raw: string): string {
  return raw.replace(
    /\x1b(?:\[[0-9:;<=>?]*[ -/]*[@-ln-~]|[\]_P^][^\x07\x1b]*(?:\x07|\x1b\\))/g,
    (seq) => (SAFE_OSC8_RE.test(seq) ? seq : ''),
  );
}

const DATA_IMAGE_INLINE_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]{16,})/g;

/**
 * Run the full-screen double-buffered 2D Cell-grid TUI compositor on an interactive TTY.
 * Preserves the GoodVibes vaporwave gradient splash on empty sessions, live streaming
 * Markdown with `web-tree-sitter` WASM syntax highlighting & ASCII Mermaid diagrams,
 * multi-lane git-graph Work Tree, mouse & keyboard text selection with chrome stripping,
 * rebindable `KeybindingsManager` + Emacs `KillRing`, non-blocking OSC palette probing,
 * and all 7 interactive workspace modals.
 */
export async function runFullScreenTuiSession(deps: FullScreenTuiDeps): Promise<void> {
  const { client, cwd, dataDir, commands, slashMap } = deps;
  const writeStdout = deps.writeStdout ?? ((ansi: string) => { process.stdout.write(ansi); });
  const getSize = deps.getSize ?? (() => ({
    cols: process.stdout.columns ?? 100,
    rows: process.stdout.rows ?? 30,
  }));

  let activeSessionId = deps.initialSession.id;
  let themeId = deps.initialThemeId;
  let activeModeOverride = deps.initialModeOverride;
  let explicitAutonomyOverride: AutonomyLevel | undefined;
  let fleetPaneOpen = deps.initialAgentPaneOpen;
  let statusMessage: string | undefined;
  let statusClearTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingYoloConfirmUntil = 0;

  const liveHistory = [...deps.initialHistory];
  const composer = new ComposerBuffer(liveHistory);
  const decoder = new TerminalInputDecoder();
  const pasteGuard = createPasteBurstGuard();
  const syntaxHighlighter = new SyntaxHighlighter();
  const selection = new SelectionManager();
  let kbSelCursor: { row: number; col: number } | null = null;
  const bookmarks = new BookmarkStore(join(dataDir, 'bookmarks.json'), join(dataDir, 'saved-blocks'));
  const foldStore = new WorkTreeFoldStore(join(dataDir, 'worktree-folds.json'));
  const workTreeFocus = new WorkTreeFocusController();
  // Hydrate persisted Work Tree folds on startup
  for (const [id, open] of Object.entries(foldStore.load())) {
    workTreeFocus.setExpanded(id, open);
  }
  const workTreeEvents: LaneEvent[] = [];
  let cachedWorkTree: PaintedWorkTree = { lines: [], blocks: [] };
  const compactionHistory: CompactionHistoryEntry[] = [];
  const keybindings = new KeybindingsManager(join(dataDir, 'keybindings.json'));
  let probedPalette: TerminalPalette | undefined;

  const compositor = new TuiCompositor(writeStdout, getSize);

  const transcriptBlocks: TranscriptBlock[] = [];
  const transcriptLines: string[] = [];
  let thinkingPartialLine = '';
  let turnHadAnyStreamedDelta = false;
  let activeStreamSegmentId: number | null = null;
  let streamSegmentSeq = 0;
  let streamedRawMarkdown = '';
  const activeTools = new Map<string, { label: string; startedAt: number; beadIndex: number }>();

  const getTheme = (): TuiThemePalette => deps.getEffectiveTheme(themeId, probedPalette?.mode);
  const handleOutOfBandImage = (payload: InlineImagePayload): void => {
    if (deps.noColor) return;
    emitToolResultImages([payload], writeStdout, { accessible: false });
  };
  const mdStream = new StreamingMarkdownRenderer(getTheme, undefined, {
    syntaxHighlighter,
    onInlineImage: handleOutOfBandImage,
  });

  const pushRenderedLines = (raw: string, isError = false): string[] => {
    const theme = getTheme();
    const normalized = sanitizeTranscriptAnsi(raw).replace(/\r\n?/g, '\n');
    const pieces = normalized.split('\n');
    if (pieces.length > 1 && pieces[pieces.length - 1] === '') pieces.pop();
    return pieces.map((piece) => (isError ? ansiWrap(theme.danger, piece) : piece));
  };

  const rebuildTranscriptLines = (): void => {
    const theme = getTheme();
    const cols = Math.max(40, getSize().cols - 4);
    transcriptLines.length = 0;
    for (const blk of transcriptBlocks) {
      if (blk.kind === 'lines') {
        transcriptLines.push(...blk.lines);
      } else {
        // Omit `onInlineImage` on rebuilds so historical images are NEVER re-emitted on repaints/WASM upgrades
        const rendered = renderMarkdownAnsi(blk.source, theme, cols, {
          syntaxHighlighter,
        });
        transcriptLines.push(...pushRenderedLines(rendered));
      }
    }
    if (transcriptLines.length > MAX_TRANSCRIPT_LINES) {
      transcriptLines.splice(0, transcriptLines.length - MAX_TRANSCRIPT_LINES);
    }
  };

  const appendTextToTranscript = (raw: string, isError = false, streamSegmentId?: number): void => {
    const lines = pushRenderedLines(raw, isError);
    transcriptBlocks.push({ kind: 'lines', lines, ...(streamSegmentId !== undefined ? { streamSegmentId } : {}) });
    transcriptLines.push(...lines);
    if (transcriptLines.length > MAX_TRANSCRIPT_LINES) {
      transcriptLines.splice(0, transcriptLines.length - MAX_TRANSCRIPT_LINES);
    }
  };

  /** Replace ONLY the blocks tagged with `segId` in-place so `[usage: ...]` and other non-stream blocks are preserved. */
  const commitStreamedSegment = (segId: number, markdownSource: string): void => {
    const firstIdx = transcriptBlocks.findIndex((b) => b.streamSegmentId === segId);
    const kept = transcriptBlocks.filter((b) => b.streamSegmentId !== segId);
    transcriptBlocks.length = 0;
    transcriptBlocks.push(...kept);
    if (markdownSource.length > 0) {
      const insertAt = firstIdx >= 0 ? Math.min(firstIdx, transcriptBlocks.length) : transcriptBlocks.length;
      transcriptBlocks.splice(insertAt, 0, { kind: 'markdown', source: markdownSource });
    }
    rebuildTranscriptLines();
  };

  const appendMarkdownBlock = (markdownSource: string, emitImages = true): void => {
    const theme = getTheme();
    const cols = Math.max(40, getSize().cols - 4);
    transcriptBlocks.push({ kind: 'markdown', source: markdownSource });
    const rendered = renderMarkdownAnsi(markdownSource, theme, cols, {
      syntaxHighlighter,
      ...(emitImages ? { onInlineImage: handleOutOfBandImage } : {}),
    });
    const lines = pushRenderedLines(rendered);
    transcriptLines.push(...lines);
    if (transcriptLines.length > MAX_TRANSCRIPT_LINES) {
      transcriptLines.splice(0, transcriptLines.length - MAX_TRANSCRIPT_LINES);
    }
  };

  const appendStyledLines = (raw: string, styleLine: (line: string) => string): void => {
    const clean = sanitizeTranscriptAnsi(raw).replace(/\r\n?/g, '\n');
    const lines = clean.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const styled = lines.map(styleLine);
    transcriptBlocks.push({ kind: 'lines', lines: styled });
    transcriptLines.push(...styled);
    if (transcriptLines.length > MAX_TRANSCRIPT_LINES) {
      transcriptLines.splice(0, transcriptLines.length - MAX_TRANSCRIPT_LINES);
    }
  };

  // Re-render markdown blocks whenever async `web-tree-sitter` WASM finishes parsing!
  const unsubSyntax = syntaxHighlighter.onReady(() => {
    rebuildTranscriptLines();
    renderNow();
  });

  const hydrateSessionTranscript = (sessionId: string): void => {
    transcriptBlocks.length = 0;
    transcriptLines.length = 0;
    workTreeEvents.length = 0;
    const initialMessages = client.getState().messagesBySession[sessionId] ?? [];
    const theme = getTheme();
    for (const m of initialMessages) {
      if (m.role === 'user') {
        const userLines = m.content.replace(/\r\n?/g, '\n').split('\n');
        userLines.forEach((line, idx) => {
          const prefix = idx === 0 ? `${ansiWrap(theme.accent, '❯')} ` : '  ';
          appendTextToTranscript(`${prefix}${ansiBold(line, !deps.noColor)}`);
        });
      } else if (m.role === 'assistant' && m.content) {
        // Never emit historical out-of-band images during startup hydration or session switches/restores
        appendMarkdownBlock(m.content, false);
      }
      appendTextToTranscript('');
    }
  };

  hydrateSessionTranscript(activeSessionId);

  let modal: CompositorModalState | null = null;
  let activeWorkspaceModal: ActiveWorkspaceModal | null = null;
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

  const getCurrentAutonomyLevel = (): AutonomyLevel => {
    const effectiveMode = activeModeOverride ?? client.getState().permissionMode;
    if (explicitAutonomyOverride && autonomyLevelToPermissionMode(explicitAutonomyOverride) === effectiveMode) {
      return explicitAutonomyOverride;
    }
    return permissionModeToAutonomyLevel(effectiveMode);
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

  const buildWorkspaceModalLayer = (wm: ActiveWorkspaceModal): CompositorModalState => {
    const { cols, rows } = getSize();
    const isLight = probedPalette ? probedPalette.mode === 'light' : isLightTuiTheme(getTheme());
    if (wm.kind === 'context') {
      const msgs = client.getState().messagesBySession[activeSessionId] ?? [];
      const cur = getActiveSession();
      const ctxWindow = cur.model?.includes('claude') ? 200_000 : cur.model?.includes('gemini') ? 1_000_000 : 128_000;
      const layer = buildContextInspectorModal({
        cols,
        rows,
        contextWindow: ctxWindow,
        systemTokens: 1_200,
        toolSchemaTokens: deps.toolCount * 110,
        scrollBack: wm.scrollBack,
        messages: msgs.map((m) => ({
          role: m.role,
          label: m.content.replace(/\s+/g, ' ').slice(0, 72) || '(empty)',
          tokens: Math.max(1, Math.ceil(m.content.length / 4)),
        })),
        isLight,
      });
      return { kind: 'surface', title: 'Context Inspector', query: '', items: [], selectedIndex: 0, surfaceLayer: layer };
    }
    if (wm.kind === 'compaction') {
      const layer = buildCompactionModal({
        cols,
        rows,
        entries: wm.entries,
        selectedIndex: wm.selectedIndex,
        isLight,
      });
      return { kind: 'surface', title: 'Compaction Preview & History', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'changes') {
      const layer = buildChangesModal({
        mode: 'workspace',
        cols,
        rows,
        scope: wm.scope,
        files: wm.files,
        selectedIndex: wm.selectedIndex,
        ...(wm.commentMode ? { commentDraft: wm.commentDraft } : {}),
        isLight,
      });
      return { kind: 'surface', title: 'Changes & Diff Review', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'bookmarks') {
      const layer = buildBookmarksModal({
        cols,
        rows,
        items: bookmarks.list(),
        query: wm.query,
        selectedIndex: wm.selectedIndex,
        isLight,
      });
      return { kind: 'surface', title: 'Bookmarks', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'mcp') {
      const layer = buildMcpWorkspaceModal({
        mode: wm.mode,
        cols,
        rows,
        servers: wm.servers,
        query: wm.query,
        selectedIndex: wm.selectedIndex,
        confirmRemoveId: wm.confirmRemoveId,
        form: wm.form,
        isLight,
      });
      return { kind: 'surface', title: 'MCP Workspace', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'model') {
      const layer = buildModelWorkspaceModal({
        cols,
        rows,
        models: wm.models,
        query: wm.query,
        categoryFilter: wm.categoryFilter,
        availableOnly: wm.availableOnly,
        groupBy: wm.groupBy,
        selectedIndex: wm.selectedIndex,
        isLight,
      });
      return { kind: 'surface', title: 'Model Workspace', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    const topic = ONBOARDING_TOPICS[wm.topicIndex] ?? 'model';
    const fields = wm.fieldsByTopic[topic] ?? [];
    const layer = buildOnboardingWizardModal({
      cols,
      rows,
      topic,
      fields,
      selectedIndex: wm.selectedIndex,
      isLight,
    });
    return { kind: 'surface', title: 'Onboarding Wizard', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  };

  const renderNow = (): void => {
    if (closed || !compositor.isActive()) return;
    const st = client.getState();
    const cur = getActiveSession();
    const pendingApproval = st.approvals.find((a) => a.sessionId === activeSessionId);
    const queued = st.queuedBySession[activeSessionId] ?? [];
    const theme = getTheme();
    const { cols } = getSize();

    // Recompute active workspace modal layer dynamically so resize & state mutations stay crisp
    if (activeWorkspaceModal) {
      modal = buildWorkspaceModalLayer(activeWorkspaceModal);
    }

    // Paint live multi-lane Work Tree whenever events exist so folds/focus render visibly!
    if (workTreeEvents.length > 0) {
      cachedWorkTree = paintWorkTree({
        events: workTreeEvents,
        width: cols,
        expandedIds: workTreeFocus.getExpandedIds(),
        uncappedIds: workTreeFocus.getUncappedIds(),
        focusedId: workTreeFocus.getFocusedId(),
      });
    } else {
      cachedWorkTree = { lines: [], blocks: [] };
    }

    const pendingPreview: string[] = [];
    if (thinkingPartialLine) {
      for (const seg of sanitizeTranscriptAnsi(thinkingPartialLine).replace(/\r\n?/g, '\n').split('\n')) {
        pendingPreview.push(ansiWrap(theme.muted, seg));
      }
    }
    for (const pending of mdStream.peekPendingLines()) {
      for (const seg of sanitizeTranscriptAnsi(pending).replace(/\r\n?/g, '\n').split('\n')) {
        pendingPreview.push(seg);
      }
    }
    const displayLines = pendingPreview.length > 0
      ? [...transcriptLines, ...pendingPreview]
      : transcriptLines;

    const effectivePermMode = activeModeOverride ?? st.permissionMode;
    const isLight = probedPalette ? probedPalette.mode === 'light' : isLightTuiTheme(theme);

    compositor.render({
      header: {
        driverId: cur.driverId,
        model: cur.model,
        permissionMode: effectivePermMode,
        autonomyLevel: getCurrentAutonomyLevel(),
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
      ...(cachedWorkTree.lines.length > 0 ? { workTreeLines: cachedWorkTree.lines } : {}),
      composer,
      pendingApproval,
      queued,
      fleetPaneOpen,
      fleetNodes: st.fleet.filter((n) => !n.isBackgroundService),
      modal,
      search,
      theme,
      noColor: deps.noColor,
      isLightTheme: isLight,
      terminalBg: probedPalette?.background,
      terminalFg: probedPalette?.foreground,
      preModalTransformGrid: selection.hasSelection()
        ? (grid, meta) => {
            selection.applyHighlight(
              grid,
              meta.transcriptStartRow,
              meta.transcriptHeight,
              meta.scrollTop,
              meta.historyLength,
              isLight ? '#b6e3ff' : '#264f78',
              isLight ? '#1f2328' : '#ffffff',
              'top',
            );
          }
        : undefined,
    });
  };

  const openModalPicker = (opts: {
    readonly title: string;
    readonly items: readonly PickerItem[];
    readonly placeholder?: string | undefined;
  }): Promise<PickerItem | null> => {
    if (closed) return Promise.resolve(null);
    activeWorkspaceModal = null;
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
    activeWorkspaceModal = null;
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
    activeWorkspaceModal = null;
    modal = null;
    modalResolve = null;
    renderNow();
    resolver?.(picked);
  };

  const openWorkspaceModal = async (kind: WorkspaceModalKind): Promise<void> => {
    if (closed) return;
    if (modalResolve) {
      const prev = modalResolve;
      modalResolve = null;
      prev(null);
    }

    if (kind === 'context') {
      activeWorkspaceModal = { kind: 'context', scrollBack: 0 };
      renderNow();
      return;
    }

    if (kind === 'compaction') {
      const snapRes = await client.call<{
        snapshots?: Array<{
          snapshotId: string;
          timestamp: number;
          trigger: string;
          messagesBefore: number;
          messagesAfter: number;
          tokensBeforeEstimate: number;
          tokensAfterEstimate: number;
        }>;
      }>('compaction.snapshots', { sessionId: activeSessionId }).catch(() => ({ snapshots: [] }));
      const fetched: CompactionHistoryEntry[] = (snapRes.snapshots ?? []).map((s) => ({
        snapshotId: s.snapshotId,
        createdAt: new Date(s.timestamp).toISOString(),
        trigger: s.trigger === 'manual' ? 'manual' : 'auto',
        beforeMessages: s.messagesBefore,
        afterMessages: s.messagesAfter,
        beforeTokens: s.tokensBeforeEstimate,
        afterTokens: s.tokensAfterEstimate,
      }));
      const entries = fetched.length > 0 ? fetched : [...compactionHistory];
      activeWorkspaceModal = { kind: 'compaction', entries, selectedIndex: 0 };
      renderNow();
      return;
    }

    if (kind === 'bookmarks') {
      activeWorkspaceModal = { kind: 'bookmarks', query: '', selectedIndex: 0 };
      renderNow();
      return;
    }

    if (kind === 'changes') {
      const files = await loadChangesModalFiles('working');
      activeWorkspaceModal = {
        kind: 'changes',
        scope: 'working',
        files,
        selectedIndex: 0,
        commentMode: false,
        commentDraft: '',
        comments: [],
      };
      renderNow();
      return;
    }

    if (kind === 'mcp') {
      const mcpRes = await client.call<{
        servers: Array<{ id: string; transport?: string; toolCount?: number; status?: string; target?: string }>;
      }>('mcp.servers.list', {}).catch(() => ({ servers: [] }));
      const servers: McpWorkspaceServerEntry[] = mcpRes.servers.map((s) => ({
        id: s.id,
        scope: 'project',
        transport: s.transport === 'http' ? 'http' : s.transport === 'sse' || s.transport === 'http-sse' ? 'sse' : 'stdio',
        status: s.status === 'error' ? 'error' : s.status === 'disconnected' ? 'disconnected' : 'connected',
        toolCount: s.toolCount ?? 0,
        target: s.target ?? s.id,
      }));
      activeWorkspaceModal = {
        kind: 'mcp',
        mode: 'browse',
        servers,
        query: '',
        selectedIndex: 0,
        formField: 0,
        form: { name: '', scope: 'project', transport: 'stdio', target: '' },
      };
      renderNow();
      return;
    }

    if (kind === 'model') {
      const cat = await client.call<{
        providers: Array<{ id: string; configured: boolean; defaultModels: string[] }>;
      }>('providers.list', {}).catch(() => ({ providers: [] }));
      const models: ModelCatalogEntry[] = [];
      const curModel = getActiveSession().model;
      for (const p of cat.providers) {
        for (const m of p.defaultModels.slice(0, 8)) {
          models.push({
            id: m,
            provider: p.id,
            family: m.split(/[-/]/)[0] ?? p.id,
            pricingTier: p.id === 'ollama' || p.id === 'lmstudio' ? 'free' : 'standard',
            qualityTier: m.includes('opus') || m.includes('pro') || m.includes('o3') ? 'frontier' : m.includes('mini') || m.includes('haiku') || m.includes('flash') ? 'fast' : 'strong',
            contextWindow: m.includes('claude') ? 200_000 : m.includes('gemini') ? 1_000_000 : 128_000,
            available: p.configured,
            ...(m === curModel ? { pinned: true } : {}),
          });
        }
      }
      activeWorkspaceModal = {
        kind: 'model',
        models,
        query: '',
        categoryFilter: 'all',
        availableOnly: false,
        groupBy: 'provider',
        selectedIndex: 0,
      };
      renderNow();
      return;
    }

    // `setup` (Onboarding Wizard across all ONBOARDING_TOPICS)
    const cur = getActiveSession();
    const fieldsByTopic = {} as Record<OnboardingTopic, OnboardingField[]>;
    for (const t of ONBOARDING_TOPICS) {
      fieldsByTopic[t] = [
        { id: `${t}.enabled`, label: `Configure ${t}`, kind: 'checklist', description: `Enable or configure ${t} integration`, value: true },
      ];
    }
    fieldsByTopic['model'] = [
      { id: 'driver', label: 'Session Harness', kind: 'text', description: 'Active coding harness driver', value: cur.driverId },
      { id: 'model', label: 'Default Model', kind: 'modelPicker', description: 'Primary model for turns', value: cur.model ?? 'auto' },
      { id: 'theme', label: 'Terminal Theme', kind: 'text', description: 'TUI color theme or auto/system', value: themeId },
    ];
    fieldsByTopic['safety'] = [
      { id: 'autonomy', label: 'Autonomy Level', kind: 'text', description: 'Autonomy slider setting (off..yolo)', value: getCurrentAutonomyLevel() },
      { id: 'sandbox', label: 'OS Contained Sandbox', kind: 'checklist', description: 'Run shell & harness tools inside OS sandbox', value: true },
    ];
    activeWorkspaceModal = {
      kind: 'setup',
      topicIndex: 0,
      selectedIndex: 0,
      fieldsByTopic,
    };
    renderNow();
  };

  const loadChangesModalFiles = async (scope: ChangesViewScope): Promise<ChangedFileEntry[]> => {
    const mode = scope === 'staged' ? 'staged' : scope === 'head' ? 'head' : 'unstaged';
    const [statusRes, diffRes] = await Promise.all([
      client.call<{
        files?: Array<{ path: string; indexStatus?: string; worktreeStatus?: string; staged?: boolean }>;
      }>('git.status', { cwd }).catch(() => null),
      client.call<{ diff?: string }>('git.diff', { cwd, mode }).catch(() => null),
    ]);
    const diffText = diffRes?.diff ?? '';
    // Parse unified diff into per-file sections so hunks and semantic diffs are accurate per file
    const byPath = new Map<string, { added: number; removed: number; hunks: string[]; before: string[]; after: string[] }>();
    let curPath: string | null = null;
    for (const line of diffText.split('\n')) {
      const hdr = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (hdr) {
        curPath = hdr[2]!;
        if (!byPath.has(curPath)) byPath.set(curPath, { added: 0, removed: 0, hunks: [], before: [], after: [] });
        continue;
      }
      if (!curPath) continue;
      const entry = byPath.get(curPath)!;
      if (line.startsWith('@@')) {
        entry.hunks.push(line);
      } else if (line.startsWith('+') && !line.startsWith('+++')) {
        entry.added += 1;
        entry.hunks.push(line);
        entry.after.push(line.slice(1));
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        entry.removed += 1;
        entry.hunks.push(line);
        entry.before.push(line.slice(1));
      } else if (line.startsWith(' ')) {
        entry.before.push(line.slice(1));
        entry.after.push(line.slice(1));
      }
    }

    const stagedByPath = new Map<string, boolean>();
    for (const f of statusRes?.files ?? []) {
      const isStaged = f.staged ?? (Boolean(f.indexStatus) && f.indexStatus !== ' ' && f.indexStatus !== '?');
      const hasWorktreeChange = Boolean(f.worktreeStatus) && f.worktreeStatus !== ' ';
      const isUntracked = f.indexStatus === '?' || f.worktreeStatus === '?';
      stagedByPath.set(f.path, isStaged);
      const includeForScope =
        scope === 'staged'
          ? isStaged
          : scope === 'head'
            ? (isStaged || hasWorktreeChange || isUntracked)
            : (hasWorktreeChange || isUntracked);
      if (includeForScope && !byPath.has(f.path)) {
        byPath.set(f.path, { added: 0, removed: 0, hunks: [], before: [], after: [] });
      }
    }

    const files: ChangedFileEntry[] = [];
    for (const [path, info] of byPath.entries()) {
      const staged = stagedByPath.get(path) ?? (scope === 'staged');
      const sem = info.before.length > 0 || info.after.length > 0
        ? computeSemanticDiff(info.before.join('\n'), info.after.join('\n'))
        : undefined;
      files.push({
        path,
        added: info.added,
        removed: info.removed,
        staged,
        ...(sem && sem.totalChanges > 0 ? { semanticDiff: sem } : {}),
        ...(info.hunks.length > 0 ? { hunks: info.hunks.slice(0, 30) } : {}),
      });
    }
    return files;
  };

  const handleWorkspaceModalKey = (ev: Extract<TerminalEvent, { kind: 'key' }>, nav: ReturnType<KeybindingsManager['translateNavigation']>): void => {
    const wm = activeWorkspaceModal;
    if (!wm) return;

    if (nav === 'back' || (ev.ctrl && ev.name === 'c')) {
      if (wm.kind === 'changes' && wm.commentMode) {
        wm.commentMode = false;
        wm.commentDraft = '';
        renderNow();
        return;
      }
      if (wm.kind === 'mcp' && wm.mode === 'form') {
        wm.mode = 'browse';
        renderNow();
        return;
      }
      if (wm.kind === 'mcp' && wm.confirmRemoveId) {
        wm.confirmRemoveId = undefined;
        renderNow();
        return;
      }
      closeModal(null);
      return;
    }

    if (wm.kind === 'context') {
      if (nav === 'move-up' || ev.name === 'up') {
        wm.scrollBack += 1;
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down') {
        wm.scrollBack = Math.max(0, wm.scrollBack - 1);
        renderNow();
      } else if (ev.char === 'c') {
        closeModal(null);
        lineChain = lineChain.then(() => deps.executeLine('/compact', ioHooks));
      } else if (ev.char === 'q') {
        closeModal(null);
      }
      return;
    }

    if (wm.kind === 'compaction') {
      if (nav === 'move-up' || ev.name === 'up') {
        wm.selectedIndex = Math.max(0, wm.selectedIndex - 1);
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down') {
        wm.selectedIndex = Math.min(Math.max(0, wm.entries.length - 1), wm.selectedIndex + 1);
        renderNow();
      } else if (nav === 'choose' || ev.name === 'return') {
        const snap = wm.entries[wm.selectedIndex];
        closeModal(null);
        if (snap) {
          void client.call('compaction.restore', { sessionId: activeSessionId, snapshotRef: snap.snapshotId })
            .then(async () => {
              await client.loadSessionDetail(activeSessionId).catch(() => {});
              hydrateSessionTranscript(activeSessionId);
              setTransientStatus(`Restored compaction snapshot "${snap.snapshotId}"`);
            })
            .catch((err) => setTransientStatus(`Compaction restore failed: ${err instanceof Error ? err.message : String(err)}`));
        } else {
          setTransientStatus('No compaction snapshot selected');
        }
      } else if (ev.char === 'q') {
        closeModal(null);
      }
      return;
    }

    if (wm.kind === 'changes') {
      if (wm.commentMode) {
        if (ev.name === 'return') {
          const activeFile = wm.files[wm.selectedIndex];
          if (activeFile && wm.commentDraft.trim()) {
            wm.comments.push({ path: activeFile.path, comment: wm.commentDraft.trim() });
            const steerMsg = buildSteerMessageFromReviewComments(wm.comments);
            wm.commentMode = false;
            wm.commentDraft = '';
            closeModal(null);
            composer.setValue(steerMsg);
            setTransientStatus('Loaded diff review comments into composer');
            renderNow();
            return;
          }
          wm.commentMode = false;
          renderNow();
        } else if (ev.name === 'backspace') {
          wm.commentDraft = wm.commentDraft.slice(0, -1);
          renderNow();
        } else if (ev.char && !ev.ctrl && !ev.alt) {
          wm.commentDraft += ev.char;
          renderNow();
        }
        return;
      }
      if (nav === 'move-up' || ev.name === 'up') {
        wm.selectedIndex = Math.max(0, wm.selectedIndex - 1);
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down') {
        wm.selectedIndex = Math.min(Math.max(0, wm.files.length - 1), wm.selectedIndex + 1);
        renderNow();
      } else if (ev.char === 'v') {
        const scopes: readonly ChangesViewScope[] = ['session', 'working', 'staged', 'head'];
        const nextScope = scopes[(scopes.indexOf(wm.scope) + 1) % scopes.length]!;
        wm.scope = nextScope;
        wm.selectedIndex = 0;
        renderNow();
        void loadChangesModalFiles(nextScope).then((refreshed) => {
          if (activeWorkspaceModal?.kind === 'changes' && activeWorkspaceModal.scope === nextScope) {
            activeWorkspaceModal.files = refreshed;
            renderNow();
          }
        });
      } else if (ev.char === 's') {
        const cur = wm.files[wm.selectedIndex];
        if (cur) {
          const targetMethod = cur.staged ? 'git.unstage' : 'git.stage';
          void client.call(targetMethod, { cwd, paths: [cur.path] })
            .then(() => {
              if (activeWorkspaceModal?.kind === 'changes') {
                const idx = activeWorkspaceModal.files.findIndex((f) => f.path === cur.path);
                if (idx >= 0) {
                  activeWorkspaceModal.files[idx] = { ...activeWorkspaceModal.files[idx]!, staged: !cur.staged };
                }
                setTransientStatus(`${cur.staged ? 'Unstaged' : 'Staged'} ${cur.path}`);
              }
            })
            .catch((err) => setTransientStatus(`Git stage error: ${err instanceof Error ? err.message : String(err)}`));
        }
      } else if (ev.char === 'c') {
        wm.commentMode = true;
        wm.commentDraft = '';
        renderNow();
      } else if (ev.char === 'q') {
        closeModal(null);
      }
      return;
    }

    if (wm.kind === 'bookmarks') {
      const filtered = filterBookmarks(bookmarks.list(), wm.query);
      if (nav === 'move-up' || ev.name === 'up') {
        wm.selectedIndex = Math.max(0, wm.selectedIndex - 1);
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down') {
        wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + 1);
        renderNow();
      } else if (nav === 'choose' || ev.name === 'return') {
        const item = filtered[wm.selectedIndex];
        closeModal(null);
        if (item) {
          const savedPath = bookmarks.savedFileFor(item.key);
          if (savedPath) {
            try {
              const content = readFileSync(savedPath, 'utf8');
              void copyToClipboard(content, { writeTerminal: writeStdout, cwd });
              setTransientStatus(`Opened & copied saved bookmark "${item.key}" (${savedPath})`);
            } catch {
              setTransientStatus(`Bookmark "${item.key}" (${savedPath})`);
            }
          } else {
            setTransientStatus(`Selected bookmark "${item.label}" [${item.key}]`);
          }
        }
      } else if (ev.name === 'delete' || (ev.ctrl && ev.name === 'd')) {
        const item = filtered[wm.selectedIndex];
        if (item) {
          bookmarks.remove(item.key);
          wm.selectedIndex = Math.max(0, wm.selectedIndex - 1);
          renderNow();
        }
      } else if (ev.name === 'backspace') {
        wm.query = wm.query.slice(0, -1);
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        wm.query += ev.char;
        wm.selectedIndex = 0;
        renderNow();
      }
      return;
    }

    if (wm.kind === 'mcp') {
      if (wm.confirmRemoveId) {
        if (ev.char === 'y' || ev.char === 'Y') {
          const id = wm.confirmRemoveId;
          wm.confirmRemoveId = undefined;
          wm.servers = wm.servers.filter((s) => s.id !== id);
          void client.call('mcp.servers.remove', { id }).catch(() => {});
          setTransientStatus(`Removed MCP server "${id}"`);
          renderNow();
        } else if (ev.char === 'n' || ev.char === 'N') {
          wm.confirmRemoveId = undefined;
          renderNow();
        }
        return;
      }
      if (wm.mode === 'form') {
        if (ev.name === 'tab') {
          wm.formField = ((wm.formField + 1) % 4) as 0 | 1 | 2 | 3;
          renderNow();
        } else if (ev.name === 'return') {
          const id = wm.form.name.trim();
          const target = wm.form.target.trim();
          if (id && target) {
            const rpcTransport = wm.form.transport === 'stdio' ? 'stdio' : 'http';
            const rpcPayload = rpcTransport === 'http'
              ? { id, transport: 'http' as const, url: target }
              : { id, transport: 'stdio' as const, command: target.split(/\s+/).filter(Boolean), cwd };
            void client.call('mcp.servers.add', rpcPayload)
              .then(() => {
                if (activeWorkspaceModal?.kind === 'mcp') {
                  activeWorkspaceModal.servers = [
                    ...activeWorkspaceModal.servers.filter((s) => s.id !== id),
                    {
                      id,
                      scope: wm.form.scope,
                      transport: rpcTransport,
                      status: 'connected',
                      toolCount: 0,
                      target,
                    },
                  ];
                  activeWorkspaceModal.mode = 'browse';
                }
                setTransientStatus(`Connected & saved MCP server "${id}"`);
              })
              .catch((err) => {
                setTransientStatus(`MCP add failed: ${err instanceof Error ? err.message : String(err)}`);
              });
          } else {
            setTransientStatus('MCP server requires both Name and Command/URL');
          }
          renderNow();
        } else if (ev.name === 'backspace') {
          if (wm.formField === 0) wm.form.name = wm.form.name.slice(0, -1);
          else if (wm.formField === 3) wm.form.target = wm.form.target.slice(0, -1);
          renderNow();
        } else if (ev.char && !ev.ctrl && !ev.alt) {
          if (wm.formField === 0) wm.form.name += ev.char;
          else if (wm.formField === 1) wm.form.scope = wm.form.scope === 'project' ? 'global' : 'project';
          else if (wm.formField === 2) {
            wm.form.transport = wm.form.transport === 'stdio' ? 'http' : 'stdio';
          } else {
            wm.form.target += ev.char;
          }
          renderNow();
        }
        return;
      }
      const q = wm.query.trim().toLowerCase();
      const filtered = q ? wm.servers.filter((s) => s.id.toLowerCase().includes(q) || s.target.toLowerCase().includes(q)) : wm.servers;
      if (nav === 'move-up' || ev.name === 'up') {
        wm.selectedIndex = Math.max(0, wm.selectedIndex - 1);
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down') {
        wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + 1);
        renderNow();
      } else if (ev.char === 'a' && wm.query === '') {
        wm.mode = 'form';
        wm.formField = 0;
        renderNow();
      } else if (ev.char === 'd' && wm.query === '') {
        const cur = filtered[wm.selectedIndex];
        if (cur) {
          wm.confirmRemoveId = cur.id;
          renderNow();
        }
      } else if (ev.char === 'r' && wm.query === '') {
        void client.call('mcp.servers.list', {}).then(() => setTransientStatus('Reloaded MCP runtime')).catch(() => {});
        renderNow();
      } else if (ev.name === 'backspace') {
        wm.query = wm.query.slice(0, -1);
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        wm.query += ev.char;
        wm.selectedIndex = 0;
        renderNow();
      }
      return;
    }

    if (wm.kind === 'model') {
      const sections = groupModelCatalog(wm.models, wm);
      const flat = sections.flatMap((s) => s.models);
      if (nav === 'move-up' || ev.name === 'up') {
        wm.selectedIndex = flat.length > 0 ? (wm.selectedIndex - 1 + flat.length) % flat.length : 0;
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down') {
        wm.selectedIndex = flat.length > 0 ? (wm.selectedIndex + 1) % flat.length : 0;
        renderNow();
      } else if (nav === 'choose' || ev.name === 'return') {
        const chosen = flat[wm.selectedIndex];
        closeModal(null);
        if (chosen) {
          void client.call('session.update', { sessionId: activeSessionId, model: chosen.id })
            .then(() => setTransientStatus(`Model set to "${chosen.id}"`))
            .catch((err) => setTransientStatus(`Model error: ${err instanceof Error ? err.message : String(err)}`));
        }
      } else if (ev.ctrl && ev.name === 'g') {
        const order: readonly ModelGroupBy[] = ['provider', 'family', 'pricingTier', 'qualityTier'];
        wm.groupBy = order[(order.indexOf(wm.groupBy) + 1) % order.length]!;
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.char === 'g' && wm.query === '') {
        const order: readonly ModelGroupBy[] = ['provider', 'family', 'pricingTier', 'qualityTier'];
        wm.groupBy = order[(order.indexOf(wm.groupBy) + 1) % order.length]!;
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.char === 'f' && wm.query === '') {
        const cats: readonly ModelCategoryFilter[] = ['all', 'free', 'paid', 'subscription'];
        wm.categoryFilter = cats[(cats.indexOf(wm.categoryFilter) + 1) % cats.length]!;
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.char === 'a' && wm.query === '') {
        wm.availableOnly = !wm.availableOnly;
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.name === 'backspace') {
        wm.query = wm.query.slice(0, -1);
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        wm.query += ev.char;
        wm.selectedIndex = 0;
        renderNow();
      }
      return;
    }

    // `setup` (Onboarding Wizard)
    const topic = ONBOARDING_TOPICS[wm.topicIndex] ?? 'model';
    const fields = wm.fieldsByTopic[topic] ?? [];
    if (nav === 'move-left' || ev.name === 'left') {
      wm.topicIndex = (wm.topicIndex - 1 + ONBOARDING_TOPICS.length) % ONBOARDING_TOPICS.length;
      wm.selectedIndex = 0;
      renderNow();
    } else if (nav === 'move-right' || ev.name === 'right') {
      wm.topicIndex = (wm.topicIndex + 1) % ONBOARDING_TOPICS.length;
      wm.selectedIndex = 0;
      renderNow();
    } else if (nav === 'move-up' || ev.name === 'up') {
      wm.selectedIndex = Math.max(0, wm.selectedIndex - 1);
      renderNow();
    } else if (nav === 'move-down' || ev.name === 'down') {
      wm.selectedIndex = Math.min(Math.max(0, fields.length - 1), wm.selectedIndex + 1);
      renderNow();
    } else if (ev.char === ' ' || nav === 'choose' || ev.name === 'return') {
      const f = fields[wm.selectedIndex];
      if (f) {
        if (typeof f.value === 'boolean') {
          fields[wm.selectedIndex] = { ...f, value: !f.value, dirty: true };
        } else if (f.id === 'autonomy') {
          const curIdx = AUTONOMY_LEVELS.indexOf(f.value as AutonomyLevel);
          const next = AUTONOMY_LEVELS[(curIdx + 1) % AUTONOMY_LEVELS.length]!;
          fields[wm.selectedIndex] = { ...f, value: next, dirty: true };
        } else if (f.id === 'driver') {
          const allowed: readonly DriverId[] = DRIVER_IDS.filter((d) => d !== 'antigravity');
          const curIdx = allowed.indexOf(f.value as DriverId);
          fields[wm.selectedIndex] = { ...f, value: allowed[(curIdx + 1) % allowed.length]!, dirty: true };
        } else if (f.id === 'theme') {
          const themeChoices = ['auto', ...getAllTuiThemes(dataDir).map((t) => t.id)];
          const curIdx = themeChoices.indexOf(String(f.value));
          fields[wm.selectedIndex] = { ...f, value: themeChoices[(curIdx + 1) % themeChoices.length]!, dirty: true };
        }
        renderNow();
      }
    } else if (ev.ctrl && ev.name === 's') {
      const modelFields = wm.fieldsByTopic['model'] ?? [];
      const driverField = modelFields.find((f) => f.id === 'driver');
      if (driverField && typeof driverField.value === 'string' && driverField.dirty) {
        void client.call('session.update', { sessionId: activeSessionId, driverId: driverField.value as DriverId }).catch(() => {});
      }
      const themeField = modelFields.find((f) => f.id === 'theme');
      if (themeField && typeof themeField.value === 'string' && themeField.dirty) {
        ioHooks.setThemeId(themeField.value);
        void client.call('settings.set', { key: 'display.theme', value: themeField.value }).catch(() => {});
      }
      const safetyFields = wm.fieldsByTopic['safety'] ?? [];
      const autoField = safetyFields.find((f) => f.id === 'autonomy');
      if (autoField && typeof autoField.value === 'string' && autoField.dirty) {
        const lvl = autoField.value as AutonomyLevel;
        explicitAutonomyOverride = lvl;
        const mapped = autonomyLevelToPermissionMode(lvl);
        if (activeModeOverride !== undefined) {
          activeModeOverride = mapped;
          void client.call('session.setOverrides', { sessionId: activeSessionId, permissionMode: mapped }).catch(() => {});
        } else {
          void client.call('permissions.setMode', { mode: mapped }).catch(() => {});
          void client.call('settings.set', { key: 'autonomy.level', value: lvl }).catch(() => {});
        }
      }
      closeModal(null);
      setTransientStatus('Saved Onboarding Wizard configuration');
    }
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
      explicitAutonomyOverride = undefined;
      thinkingPartialLine = '';
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      activeTools.clear();
      mdStream.reset();
      compositor.scrollToBottom();
      hydrateSessionTranscript(id);
      renderNow();
    },
    getThemeId: () => themeId,
    setThemeId: (id: string) => {
      themeId = id;
      rebuildTranscriptLines();
      renderNow();
    },
    getModeOverride: () => activeModeOverride,
    setModeOverride: (m: PermissionMode | undefined) => {
      activeModeOverride = m;
      explicitAutonomyOverride = m ? permissionModeToAutonomyLevel(m) : undefined;
      renderNow();
    },
    getAgentPaneOpen: () => fleetPaneOpen,
    setAgentPaneOpen: (v: boolean) => {
      fleetPaneOpen = v;
      renderNow();
    },
    clearTranscript: () => {
      transcriptBlocks.length = 0;
      transcriptLines.length = 0;
      workTreeEvents.length = 0;
      thinkingPartialLine = '';
      streamedRawMarkdown = '';
      mdStream.reset();
      compositor.scrollToBottom();
      renderNow();
    },
    openPalette: async () => {
      await openCommandPalette();
    },
    openWorkspaceModal: async (kind: WorkspaceModalKind) => {
      await openWorkspaceModal(kind);
    },
    exitTui: () => {
      finishLoop?.();
    },
  };

  const openCommandPalette = async (): Promise<void> => {
    const items: PickerItem[] = [
      { id: '__modal:model', label: 'Model Workspace', category: 'Modal', detail: 'Grouped by provider, family, pricing, and quality tier' },
      { id: '__modal:autonomy', label: 'Autonomy Level Dial', category: 'Modal', detail: AUTONOMY_LEVELS.join(' · ') },
      { id: '__modal:driver', label: 'Switch Harness / Driver', category: 'Modal', detail: 'GoodVibes Native, Claude Code, Codex, OpenCode, Muse, ACP' },
      { id: '__modal:mode', label: 'Switch Permission Mode', category: 'Modal', detail: PERMISSION_MODES.join(' · ') },
      { id: '__modal:effort', label: 'Set Reasoning Effort', category: 'Modal', detail: REASONING_EFFORTS.join(' · ') },
      { id: '__modal:context', label: 'Context Inspector', category: 'Modal', detail: 'Inspect token budget, breakdown, and active messages' },
      { id: '__modal:compaction', label: 'Compaction Preview & History', category: 'Modal', detail: 'Inspect context compaction eligibility and snapshots' },
      { id: '__modal:diff', label: 'Changes & Diff Review', category: 'Modal', detail: 'Working tree diff, semantic symbols, and review comments' },
      { id: '__modal:bookmarks', label: 'Bookmarks & Saved Blocks', category: 'Modal', detail: 'Search and manage saved transcript excerpts' },
      { id: '__modal:mcp', label: 'MCP Workspace', category: 'Modal', detail: 'Configured MCP servers, tools, OAuth, and health' },
      { id: '__modal:sessions', label: 'Switch Session / Branch', category: 'Modal', detail: 'Resume or switch active chat' },
      { id: '__modal:theme', label: 'Choose Terminal Theme', category: 'Modal', detail: 'Bundled, custom, and auto/system palette probing' },
      { id: '__modal:modules', label: 'Toggle Opt-In Modules', category: 'Modal', detail: 'Enable or disable live modules' },
      { id: '__modal:fleet', label: 'Toggle Fleet & Autonomy Cockpit', category: 'Modal', detail: 'Active subagents, harnesses, approvals' },
      { id: '__modal:setup', label: 'Onboarding Wizard (/setup)', category: 'Modal', detail: 'Configure providers, harness, autonomy, and theme' },
      { id: '__modal:shortcuts', label: 'Keyboard Shortcuts', category: 'Help', detail: 'View navigation, Work Tree, and Emacs Kill Ring keys' },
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

    if (picked.id === '__modal:shortcuts') { openShortcutsModal(); return; }
    if (picked.id === '__modal:context') { await openWorkspaceModal('context'); return; }
    if (picked.id === '__modal:compaction') { await openWorkspaceModal('compaction'); return; }
    if (picked.id === '__modal:bookmarks') { await openWorkspaceModal('bookmarks'); return; }
    if (picked.id === '__modal:mcp') { await openWorkspaceModal('mcp'); return; }
    if (picked.id === '__modal:setup') { await openWorkspaceModal('setup'); return; }
    if (picked.id === '__modal:model') { await openWorkspaceModal('model'); return; }
    if (picked.id === '__modal:diff') { await openWorkspaceModal('changes'); return; }

    if (picked.id === '__modal:autonomy') {
      const lvlPicked = await openModalPicker({
        title: 'Set Autonomy Level',
        items: AUTONOMY_LEVELS.map((lvl) => ({
          id: lvl,
          label: lvl === 'yolo' ? 'YOLO!' : lvl === 'off' ? 'off (plan-only)' : lvl,
          category: 'Autonomy',
          detail: `maps to ${autonomyLevelToPermissionMode(lvl)}`,
        })),
      });
      if (lvlPicked) {
        const nextLvl = lvlPicked.id as AutonomyLevel;
        if (nextLvl === 'yolo') {
          const confirm = await openModalPicker({
            title: 'Confirm YOLO! Autonomy (never-run still enforced)',
            items: [
              { id: 'cancel', label: 'Cancel — keep current autonomy level', category: 'Safe' },
              { id: 'confirm', label: 'Enable YOLO! autonomy', category: 'Confirm' },
            ],
          });
          if (!confirm || confirm.id !== 'confirm') {
            setTransientStatus('Cancelled YOLO! autonomy switch');
            return;
          }
        }
        explicitAutonomyOverride = nextLvl;
        const mappedMode = autonomyLevelToPermissionMode(nextLvl);
        if (activeModeOverride !== undefined) {
          activeModeOverride = mappedMode;
          await client.call('session.setOverrides', { sessionId: activeSessionId, permissionMode: mappedMode }).catch(() => {});
        } else {
          await client.call('permissions.setMode', { mode: mappedMode }).catch(() => {});
          await client.call('settings.set', { key: 'autonomy.level', value: nextLvl }).catch(() => {});
        }
        setTransientStatus(`Autonomy set to "${nextLvl}" (${mappedMode})`);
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
        explicitAutonomyOverride = permissionModeToAutonomyLevel(nextMode);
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
        items: [
          { id: 'auto', label: 'Auto (OSC Palette Probe)', category: 'Theme', detail: 'auto' },
          ...getAllTuiThemes(dataDir).map((t) => ({ id: t.id, label: t.name, category: 'Theme', detail: t.id })),
        ],
      });
      if (tPicked) {
        themeId = tPicked.id;
        rebuildTranscriptLines();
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
      renderNow();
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

  const openExternalEditorNow = (): void => {
    process.off('SIGINT', onSigint);
    if (!deps.subscribeStdin) process.stdin.off('data', onStdinData);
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
      if (!deps.subscribeStdin) process.stdin.on('data', onStdinData);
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
      if (workTreeEvents.length === 0) {
        workTreeEvents.push({ kind: 'head', id: 'head', label: getActiveSession().title });
      }
      workTreeEvents.push({ kind: 'turn', id: `turn:${Date.now()}`, label: trimmed.slice(0, 80) });
    }
    renderNow();
    lineChain = lineChain.then(() => deps.executeLine(trimmed, ioHooks));
  };

  const resolvingApprovalIds = new Set<string>();

  const copyActiveSelection = (): boolean => {
    const frame = compositor.getLastFrame();
    if (!frame || !selection.hasSelection()) return false;
    const text = selection.getSelectedText(frame.historyLines);
    if (!text) return false;
    void copyToClipboard(text, { writeTerminal: writeStdout, cwd })
      .then((outcome) => {
        if (outcome === 'copied') setTransientStatus(`Copied ${text.length} chars to clipboard`);
        else if (outcome === 'sent') setTransientStatus(`Sent ${text.length} chars via OSC 52`);
      })
      .catch(() => {});
    return true;
  };

  const handleTerminalEvent = (ev: TerminalEvent): void => {
    if (closed) return;

    if (ev.kind === 'mouse_wheel') {
      if (!modal) {
        compositor.scrollBy(ev.direction === 'up' ? 3 : -3);
        renderNow();
      }
      return;
    }

    if (ev.kind === 'mouse_down' || ev.kind === 'mouse_drag' || ev.kind === 'mouse_up') {
      if (modal) return;
      const frame = compositor.getLastFrame();
      if (!frame || frame.historyLines.length === 0) return;
      const vpRow = ev.row - frame.transcriptStartRow;
      const histRow = SelectionManager.viewportRowToHistoryRow(
        vpRow,
        frame.scrollTop,
        frame.transcriptHeight,
        frame.historyLines.length,
        'top',
      );
      if (ev.kind === 'mouse_down' && ev.button === 0) {
        kbSelCursor = null;
        selection.startDrag(ev.col, histRow);
        renderNow();
      } else if (ev.kind === 'mouse_drag' && ev.button === 0) {
        selection.updateDrag(ev.col, histRow);
        renderNow();
      } else if (ev.kind === 'mouse_up' && ev.button === 0) {
        selection.endDrag(ev.col, histRow);
        copyActiveSelection();
        renderNow();
      }
      return;
    }

    if (ev.kind === 'paste') {
      selection.clear();
      kbSelCursor = null;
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

    // `ev` is strictly `{ kind: 'key', ... }`
    if (ev.kind !== 'key') return;

    const keyInput = {
      name: ev.name,
      ...(ev.ctrl ? { ctrl: true } : {}),
      ...(ev.alt ? { alt: true } : {}),
      ...(ev.shift ? { shift: true } : {}),
    };

    // 1. Active Modal takes priority
    if (modal) {
      const nav = keybindings.translateNavigation(keyInput);
      if (activeWorkspaceModal) {
        handleWorkspaceModalKey(ev, nav);
        return;
      }
      if (nav === 'back' || (ev.ctrl && ev.name === 'c')) {
        closeModal(null);
        return;
      }
      if (modal.kind === 'shortcuts') {
        if (nav === 'choose' || ev.char === '?' || ev.char === 'q') closeModal(null);
        return;
      }
      const filtered = filterPickerItems(modal.items, modal.query);
      if (nav === 'move-up' || (ev.ctrl && ev.name === 'p')) {
        const nextIdx = filtered.length > 0 ? (modal.selectedIndex - 1 + filtered.length) % filtered.length : 0;
        modal = { ...modal, selectedIndex: nextIdx };
        renderNow();
      } else if (nav === 'move-down' || (ev.ctrl && ev.name === 'n')) {
        const nextIdx = filtered.length > 0 ? (modal.selectedIndex + 1) % filtered.length : 0;
        modal = { ...modal, selectedIndex: nextIdx };
        renderNow();
      } else if (nav === 'choose') {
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

    // Keyboard text selection (`Shift+Arrows`) when composer is empty
    if (ev.shift && !ev.ctrl && !ev.alt && composer.isEmpty() && ['up', 'down', 'left', 'right'].includes(ev.name)) {
      const frame = compositor.getLastFrame();
      if (frame && frame.historyLines.length > 0) {
        const cur = kbSelCursor ?? { row: Math.max(0, frame.historyLines.length - 1), col: 0 };
        const next = {
          row: Math.max(0, Math.min(frame.historyLines.length - 1, cur.row + (ev.name === 'up' ? -1 : ev.name === 'down' ? 1 : 0))),
          col: Math.max(0, Math.min(frame.cols, cur.col + (ev.name === 'left' ? -1 : ev.name === 'right' ? 1 : 0))),
        };
        selection.extendByKeyboard(cur, next);
        kbSelCursor = next;
        renderNow();
        return;
      }
    }

    // Copy active selection on Ctrl+C (before falling through to cancel/exit)
    if (ev.ctrl && ev.name === 'c') {
      if (selection.hasSelection()) {
        copyActiveSelection();
        selection.clear();
        kbSelCursor = null;
        renderNow();
        return;
      }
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

    // Clear selection on any other key press
    if (selection.hasSelection()) {
      if (ev.char === 'y' && composer.isEmpty() && !ev.ctrl && !ev.alt) {
        copyActiveSelection();
        selection.clear();
        kbSelCursor = null;
        renderNow();
        return;
      }
      selection.clear();
      kbSelCursor = null;
    }

    if (ev.ctrl && ev.name === 'd' && composer.isEmpty()) {
      finishLoop?.();
      return;
    }

    if (ev.name === 'escape') {
      if (keybindings.isLeaderPending()) {
        keybindings.cancelLeader();
        setTransientStatus('Cancelled leader chord');
        return;
      }
      if (workTreeFocus.isFocused()) {
        workTreeFocus.leaveFocus();
        setTransientStatus('Exited Work Tree focus');
        renderNow();
        return;
      }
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

    // 3. Rebindable Global & Leader Keybindings (`KeybindingsManager`)
    const resolvedAction = keybindings.resolve(keyInput, ['global']);
    if (resolvedAction === 'leader') {
      setTransientStatus('Leader (Ctrl+G) — e:$EDITOR · m:Models · d:Diff · c:Context · b:Bookmarks · p:MCP · s:Setup');
      return;
    }
    if (resolvedAction === 'palette.open') {
      void openCommandPalette().catch((err) => setTransientStatus(`Palette error: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    if (resolvedAction === 'history.search') {
      void openHistorySearch().catch((err) => setTransientStatus(`History error: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    if (resolvedAction === 'transcript.search') {
      search = { active: true, query: '', matchIndex: 0 };
      renderNow();
      return;
    }
    if (resolvedAction === 'fleet.toggle') {
      fleetPaneOpen = !fleetPaneOpen;
      renderNow();
      return;
    }
    if (resolvedAction === 'editor.open') {
      openExternalEditorNow();
      return;
    }
    if (resolvedAction === 'modal.models') { void openWorkspaceModal('model'); return; }
    if (resolvedAction === 'modal.diff') { void openWorkspaceModal('changes'); return; }
    if (resolvedAction === 'modal.context') { void openWorkspaceModal('context'); return; }
    if (resolvedAction === 'modal.bookmarks') { void openWorkspaceModal('bookmarks'); return; }
    if (resolvedAction === 'modal.mcp') { void openWorkspaceModal('mcp'); return; }
    if (resolvedAction === 'modal.setup') { void openWorkspaceModal('setup'); return; }
    if (resolvedAction === 'mode.cycle') {
      const curMode = activeModeOverride ?? client.getState().permissionMode;
      const nextIdx = (PERMISSION_MODES.indexOf(curMode) + 1) % PERMISSION_MODES.length;
      const nextMode = PERMISSION_MODES[nextIdx]!;
      if (nextMode === 'yolo' && Date.now() > pendingYoloConfirmUntil) {
        pendingYoloConfirmUntil = Date.now() + 5_000;
        setTransientStatus('Press Shift+Tab again within 5s to confirm YOLO! mode', 5_000);
        return;
      }
      pendingYoloConfirmUntil = 0;
      explicitAutonomyOverride = permissionModeToAutonomyLevel(nextMode);
      const apply = activeModeOverride !== undefined
        ? client.call('session.setOverrides', { sessionId: activeSessionId, permissionMode: nextMode }).then(() => { activeModeOverride = nextMode; })
        : client.call('permissions.setMode', { mode: nextMode }).then(() => {});
      void apply.then(() => setTransientStatus(`Autonomy: ${getCurrentAutonomyLevel()} (${nextMode})`)).catch((err) => setTransientStatus(err instanceof Error ? err.message : String(err)));
      return;
    }

    // 4. Live Work Tree keyboard focus (`Alt+Up` or rebound `work-tree.focus`)
    if (workTreeFocus.isFocused()) {
      const blocks = cachedWorkTree.blocks;
      if (ev.char === 'b' && !ev.ctrl && !ev.alt) {
        const focusedId = workTreeFocus.getFocusedId();
        if (focusedId) {
          const blk = blocks.find((b) => b.id === focusedId);
          const res = bookmarks.toggle(focusedId, blk?.rawContent.split('\n')[0] ?? focusedId);
          if (res.bookmarked && blk) bookmarks.saveToFile(blk.rawContent, 'txt', focusedId);
          setTransientStatus(res.bookmarked ? `Bookmarked "${focusedId}"` : `Removed bookmark "${focusedId}"`);
          renderNow();
          return;
        }
      }
      const wtAction = workTreeFocus.handleKey(keyInput, blocks);
      if (wtAction.copyBlock) {
        void copyToClipboard(wtAction.copyBlock.rawContent, { writeTerminal: writeStdout, cwd }).then(() => {
          setTransientStatus(`Copied bead "${wtAction.copyBlock!.id}"`);
        }).catch(() => {});
        renderNow();
        return;
      }
      if (wtAction.openAgentId) {
        fleetPaneOpen = true;
        setTransientStatus(`Opened Fleet cockpit for agent "${wtAction.openAgentId}"`);
        renderNow();
        return;
      }
      if (wtAction.openProcessId) {
        setTransientStatus(`Background process "${wtAction.openProcessId}"`);
        renderNow();
        return;
      }
      if (wtAction.scrollToRow !== undefined) {
        const baseLines = Math.max(0, (compositor.getLastFrame()?.historyLines.length ?? 0) - cachedWorkTree.lines.length);
        compositor.scrollToHistoryRow(baseLines + wtAction.scrollToRow);
      }
      if (wtAction.handled) {
        const folds: Record<string, boolean> = {};
        for (const id of workTreeFocus.getExpandedIds()) folds[id] = true;
        try { foldStore.save(folds); } catch { /* ignore */ }
        if (workTreeFocus.isFocused()) {
          setTransientStatus(`Work Tree: ${workTreeFocus.getFocusedId() ?? ''} — ↑/↓ nav · ←/→/Enter fold · y copy · b bookmark · Esc exit`);
        } else {
          setTransientStatus('Exited Work Tree focus');
        }
        renderNow();
        return;
      }
    }

    if (resolvedAction === 'work-tree.focus') {
      if (cachedWorkTree.blocks.length > 0 && workTreeFocus.enterFocus(cachedWorkTree.blocks)) {
        const focusedBlk = cachedWorkTree.blocks.find((b) => b.id === workTreeFocus.getFocusedId());
        if (focusedBlk) {
          const baseLines = Math.max(0, (compositor.getLastFrame()?.historyLines.length ?? 0) - cachedWorkTree.lines.length);
          compositor.scrollToHistoryRow(baseLines + focusedBlk.startRow);
        }
        setTransientStatus(`Work Tree focus (${workTreeFocus.getFocusedId() ?? ''}) — ↑/↓ nav · ←/→/Enter fold · y copy · b bookmark · Esc exit`);
        renderNow();
        return;
      }
      compositor.scrollBy(Math.max(4, Math.floor(getSize().rows / 2)));
      renderNow();
      return;
    }

    // Scrollback navigation
    if (ev.name === 'pageup') {
      compositor.scrollBy(Math.max(4, Math.floor(getSize().rows / 2)));
      renderNow();
      return;
    }
    if (ev.name === 'pagedown' || (ev.alt && ev.name === 'down')) {
      compositor.scrollBy(-Math.max(4, Math.floor(getSize().rows / 2)));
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

    // 5. Multiline Composer editing & rebindable Emacs Kill Ring actions
    if (resolvedAction === 'composer.kill-to-start') { composer.killToLineStart(); renderNow(); return; }
    if (resolvedAction === 'composer.kill-line') { composer.killToLineEnd(); renderNow(); return; }
    if (resolvedAction === 'composer.kill-word-back') { composer.killWordBackward(); renderNow(); return; }
    if (resolvedAction === 'composer.kill-word-forward') { composer.killWordForward(); renderNow(); return; }
    if (resolvedAction === 'composer.yank') {
      if (!composer.yank()) composer.redo();
      renderNow();
      return;
    }
    if (resolvedAction === 'composer.yank-pop') { composer.yankPop(); renderNow(); return; }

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
    if (ev.ctrl && ev.name === 'a') { composer.moveLineStart(); renderNow(); return; }
    if (ev.ctrl && ev.name === 'e') { composer.moveLineEnd(); renderNow(); return; }
    if (ev.ctrl && ev.name === 'z') { composer.undo(); renderNow(); return; }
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

  // Subscribe to daemon stream events and update transcript + Work Tree live
  const unsubEvents = client.subscribeEvents((env: EventEnvelope) => {
    if (env.event.type === 'session.created' && env.event.session.parentSessionId === activeSessionId) {
      workTreeEvents.push({
        kind: 'spawn',
        id: `spawn:${env.event.session.id}`,
        parent: 'spine',
        lane: env.event.session.id,
        label: env.event.session.title,
        agentId: env.event.session.id,
      });
      renderNow();
      return;
    }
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
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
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
      turnHadAnyStreamedDelta = true;
      if (activeStreamSegmentId === null) {
        activeStreamSegmentId = ++streamSegmentSeq;
      }
      streamedRawMarkdown += env.event.delta;
      const rendered = mdStream.push(env.event.delta);
      if (rendered) {
        appendTextToTranscript(rendered, false, activeStreamSegmentId);
      }
    } else if (env.event.type === 'turn.tool_call') {
      flushThinkingLine();
      const flushed = mdStream.flush();
      if (flushed) appendTextToTranscript(flushed, false, activeStreamSegmentId ?? undefined);
      // Commit ONLY the active streamed segment in-place without touching unrelated blocks
      if (activeStreamSegmentId !== null) {
        commitStreamedSegment(activeStreamSegmentId, streamedRawMarkdown);
        activeStreamSegmentId = null;
        streamedRawMarkdown = '';
      }
      const beadIdx = workTreeEvents.length;
      workTreeEvents.push({
        kind: 'bead',
        id: `tool:${env.event.tool.callId}`,
        lane: 'spine',
        tool: env.event.tool.toolName,
        arg: env.event.tool.label,
        status: 'running',
      });
      activeTools.set(env.event.tool.callId, {
        label: env.event.tool.label,
        startedAt: env.event.tool.startedAt,
        beadIndex: beadIdx,
      });
    } else if (env.event.type === 'turn.tool_result') {
      const prev = activeTools.get(env.event.callId);
      activeTools.delete(env.event.callId);
      const detailText = env.event.detail ?? env.event.error ?? '';
      // Emit any inline data-URI images returned by tools cleanly out-of-band
      if (!deps.noColor && detailText.includes('data:image/')) {
        const imgs: InlineImagePayload[] = [];
        let m: RegExpExecArray | null;
        DATA_IMAGE_INLINE_RE.lastIndex = 0;
        while ((m = DATA_IMAGE_INLINE_RE.exec(detailText)) !== null) {
          imgs.push({ mediaType: m[1]!, base64: m[2]!, alt: prev?.label ?? env.event.callId });
        }
        if (imgs.length > 0) emitToolResultImages(imgs, writeStdout, { accessible: false });
      }
      const elapsedMs = prev ? Math.max(0, env.event.finishedAt - prev.startedAt) : undefined;
      const updatedBead: LaneEvent = {
        kind: 'bead',
        id: `tool:${env.event.callId}`,
        lane: 'spine',
        tool: prev?.label ?? env.event.callId,
        status: env.event.status === 'done' ? 'ok' : 'error',
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        ...(detailText ? { bodyLines: detailText.split('\n').filter(Boolean).slice(0, 80) } : {}),
      };
      if (prev !== undefined && workTreeEvents[prev.beadIndex]?.id === updatedBead.id) {
        workTreeEvents[prev.beadIndex] = updatedBead;
      } else {
        workTreeEvents.push(updatedBead);
      }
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
      if (activeStreamSegmentId !== null) {
        mdStream.flush();
        commitStreamedSegment(activeStreamSegmentId, streamedRawMarkdown);
        activeStreamSegmentId = null;
        streamedRawMarkdown = '';
      } else if (!turnHadAnyStreamedDelta && env.event.content) {
        appendMarkdownBlock(env.event.content);
      }
      if (workTreeEvents.length > 0 && env.event.content) {
        workTreeEvents.push({
          kind: 'answer',
          id: `ans:${Date.now()}`,
          label: env.event.content.replace(/\s+/g, ' ').slice(0, 72),
        });
      }
      appendTextToTranscript('');
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      mdStream.reset();
    } else if (env.event.type === 'turn.cancelled') {
      flushThinkingLine();
      activeTools.clear();
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      mdStream.reset();
      appendTextToTranscript(ansiWrap(theme.warning, '[Turn cancelled]'));
    } else if (env.event.type === 'turn.failed') {
      flushThinkingLine();
      activeTools.clear();
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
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

  // Bounded startup OSC palette probe routing — NEVER stays permanently attached to stdin,
  // so standalone `Escape` keypresses are never buffered or corrupted!
  let paletteProbeListener: ((chunk: string) => void) | null = null;

  const feedDecoded = (chunk: string): void => {
    for (const ev of decoder.feed(chunk)) {
      handleTerminalEvent(ev);
    }
  };

  const onStdinData = (buf: Buffer | string): void => {
    const raw = typeof buf === 'string' ? buf : buf.toString('utf8');
    if (paletteProbeListener) {
      paletteProbeListener(raw);
      return;
    }
    feedDecoded(raw);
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
  const onSigtstp = (): void => {
    compositor.leave();
    if (process.stdin.isTTY) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
    }
  };
  const onSigcont = (): void => {
    compositor.enter();
    if (process.stdin.isTTY) {
      try { process.stdin.setRawMode(true); } catch { /* ignore */ }
    }
    compositor.invalidate();
    renderNow();
  };
  const onProcessExit = (): void => {
    compositor.leave();
  };

  let unsubExternalStdin: (() => void) | undefined;

  await new Promise<void>((resolveLoop) => {
    finishLoop = (): void => {
      if (closed) return;
      closed = true;
      resolveLoop();
    };

    compositor.enter();
    if (!deps.subscribeStdin) {
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(true);
      }
      process.stdin.resume();
      process.stdin.on('data', onStdinData);
    } else {
      unsubExternalStdin = deps.subscribeStdin((chunk) => onStdinData(chunk));
    }
    process.stdout.on('resize', onResize);
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    process.on('SIGTSTP', onSigtstp);
    process.on('SIGCONT', onSigcont);
    process.on('exit', onProcessExit);

    // Non-blocking bounded OSC 10/11/4 probe ONLY when theme is `auto`/`system`
    if ((themeId === 'system' || themeId === 'auto') && (process.stdout.isTTY || deps.subscribeStdin)) {
      void probeTerminalPalette({
        write: writeStdout,
        subscribeInput: (listener) => {
          paletteProbeListener = listener;
          return () => {
            if (paletteProbeListener === listener) paletteProbeListener = null;
          };
        },
        onPassthrough: (text) => feedDecoded(text),
        timeoutMs: deps.paletteProbeTimeoutMs,
      }).then((pal) => {
        if (closed) return;
        probedPalette = pal;
        rebuildTranscriptLines();
        renderNow();
      });
    }

    syncSpinner();
    renderNow();

    deps.onReadyController?.({
      getLastFrame: () => compositor.getLastFrame(),
      feedInput: (raw) => onStdinData(raw),
      openWorkspaceModal,
      exit: () => finishLoop?.(),
    });

    if (deps.onInitialPrompt) {
      void deps.onInitialPrompt().catch((err) => {
        appendTextToTranscript(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
        renderNow();
      });
    }
  }).finally(async () => {
    closed = true;
    paletteProbeListener = null;
    if (modalResolve) {
      const resolvePendingModal = modalResolve;
      activeWorkspaceModal = null;
      modal = null;
      modalResolve = null;
      resolvePendingModal(null);
    }
    if (spinnerInterval) { clearInterval(spinnerInterval); spinnerInterval = null; }
    if (statusClearTimer) { clearTimeout(statusClearTimer); statusClearTimer = null; }
    unsubEvents();
    unsubState();
    unsubSyntax();
    unsubExternalStdin?.();
    if (!deps.subscribeStdin) {
      process.stdin.off('data', onStdinData);
      if (process.stdin.isTTY) {
        try { process.stdin.setRawMode(false); } catch { /* ignore */ }
      }
      process.stdin.pause();
    }
    process.stdout.off('resize', onResize);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.off('SIGTSTP', onSigtstp);
    process.off('SIGCONT', onSigcont);
    process.off('exit', onProcessExit);
    compositor.leave();
    try { saveCliHistory(dataDir, liveHistory, slashMap); } catch { /* ignore */ }
    await lineChain.catch(() => {});
  });
}
