import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  AUTONOMY_LEVELS,
  autonomyLevelToPermissionMode,
  DRIVER_IDS,
  parseAutonomyLevel,
  PERMISSION_MODES,
  permissionModeToAutonomyLevel,
  REASONING_EFFORTS,
  type AutonomyLevel,
  type DriverId,
  type EventEnvelope,
  type PermissionMode,
  type SessionRecord,
} from '@goodvibes/contracts';
import { assertWithinWorkspace, launchDetachedCommand, runContained, runInteractiveTtyCommand } from '@goodvibes/sandbox';
import {
  CORE_SLASH_COMMANDS,
  isVimQuitShortcut,
  PARAMETERIZED_SLASH_COMMANDS,
  redactCommandLineForHistory,
  type ResourceInspectorModalKind,
  type SlashCommandContext,
  type SlashCommandDef,
  type WorkspaceModalKind,
  type WorkspaceModalOptions,
} from '../commands.ts';
import { StreamingDeltaDeduplicator } from '../stream-dedup.ts';
import { completeAtFileCandidates, saveCliHistory } from '../tui-helpers.ts';
import { sanitizeDisplayText, sanitizeStyledAnsi, stripAllAnsi } from './ansi-sanitize.ts';
import { probeTermCaps } from './cell-grid.ts';
import {
  ComposerBuffer,
  createPasteBurstGuard,
  openExternalEditor,
  parseEditorCommand,
  trackPasteFloodGuard,
} from './composer.ts';
import {
  renderThinkingLine,
  renderTurnFailureLines,
  renderUserMessageCard,
  TUI_SHORTCUTS_HELP_LINES,
  TerminalInputDecoder,
  TuiCompositor,
  type CompositorModalState,
  type CompositorSearchState,
  type ScreenFrame,
  type SlashCompletionOverlayState,
  type TerminalEvent,
} from './compositor.ts';
import { sanitizeImageAlt } from './inline-images.ts';
import { KeybindingsManager } from './keybindings.ts';
import {
  buildAutonomyModal,
  buildBookmarksModal,
  buildChangesModal,
  buildCompactionModal,
  buildContextInspectorModal,
  buildDriversModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
  buildModulesModal,
  buildOnboardingWizardModal,
  buildPermissionsModal,
  buildProvidersModal,
  buildResourceInspectorModal,
  buildSessionPickerModal,
  buildSettingsModal,
  buildSteerMessageFromReviewComments,
  buildThemePickerModal,
  computeContextInspectorMaxScrollBack,
  computeModalBodyHeight,
  filterBookmarks,
  filterInspectorItems,
  filterMcpServers,
  filterModuleModalEntries,
  filterProviderModalEntries,
  filterSessionModalEntries,
  filterSettingsEntries,
  resolveModelWorkspaceView,
  ONBOARDING_TOPICS,
  SETTINGS_TOPICS,
  type ChangedFileEntry,
  type ChangesViewScope,
  type CompactionHistoryEntry,
  type DriverModalEntry,
  type ExposureEntry,
  type McpWorkspaceServerEntry,
  type ModelCatalogEntry,
  type ModelCategoryFilter,
  type ModelGroupBy,
  type ModuleModalEntry,
  type NeverRunEntry,
  type OnboardingField,
  type OnboardingTopic,
  type PermissionRuleEntry,
  type PermissionsTab,
  type ProviderFilterTab,
  type ProviderModalEntry,
  type ProviderOAuthModalState,
  type ResourceInspectorItem,
  type SessionModalEntry,
  type SettingsLiveContext,
  type SettingsModalEntry,
  type SettingsTopic,
  type SubscriptionAuthKind,
} from './modals.ts';
import { filterPickerItems, type PickerItem } from './palette.ts';
import {
  classifyLuminance,
  probeTerminalPalette,
  sweepPaletteReplies,
  type OscReplyEvent,
  type TerminalPalette,
} from './palette-probe.ts';
import {
  renderMarkdownAnsi,
  StreamingMarkdownRenderer,
} from './renderer.ts';
import { BookmarkStore, copyToClipboard, SelectionManager, type CopyOutcome } from './selection-clipboard.ts';
import { computeSemanticDiff, formatSemanticDiffChip } from './semantic-diff.ts';
import { SyntaxHighlighter } from './syntax-highlighter.ts';
import { ansiWrap, getAllTuiThemes, getThemeTokens, isLightTuiTheme, type TuiThemePalette } from './themes.ts';
import {
  paintWorkTree,
  WorkTreeFocusController,
  WorkTreeFoldStore,
  type LaneEvent,
  type PaintedWorkTree,
} from './work-tree.ts';

const MAX_TRANSCRIPT_LINES = 10_000;
const MAX_WORK_TREE_EVENTS = 500;
const ESCAPE_DISAMBIGUATION_MS = 25;

export type { WorkspaceModalKind } from '../commands.ts';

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
      recentCommits: string[];
      selectedIndex: number;
      diffScrollOffset: number;
      commentMode: boolean;
      commentDraft: string;
      commitMode: boolean;
      commitDraft: string;
      comments: Array<{ readonly path: string; readonly comment: string }>;
      statusNotice?: string | undefined;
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
      editingId?: string | undefined;
      formField: 0 | 1 | 2 | 3;
      form: { name: string; scope: 'project' | 'global'; transport: 'stdio' | 'http' | 'sse'; target: string };
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'model';
      models: readonly ModelCatalogEntry[];
      providerNames: Readonly<Record<string, string>>;
      selectedProvider: string | null;
      query: string;
      categoryFilter: ModelCategoryFilter;
      availableOnly: boolean;
      groupBy: ModelGroupBy;
      selectedIndex: number;
      refreshing: boolean;
      statusNotice?: string | undefined;
      fetchedAt?: number | null | undefined;
      loadTicket: number;
    }
  | {
      readonly kind: 'providers';
      providers: ProviderModalEntry[];
      query: string;
      filter: ProviderFilterTab;
      selectedIndex: number;
      mode: 'browse' | 'set-key' | 'oauth-pending';
      keyDraft: string;
      codeDraft: string;
      oauthInfo?: ProviderOAuthModalState | undefined;
      refreshing: boolean;
      statusNotice?: string | undefined;
      loadTicket: number;
    }
  | {
      readonly kind: 'drivers';
      drivers: DriverModalEntry[];
      selectedIndex: number;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'permissions';
      tab: PermissionsTab;
      rules: PermissionRuleEntry[];
      neverRun: NeverRunEntry[];
      exposures: ExposureEntry[];
      selectedIndex: number;
      addingNeverRun: boolean;
      neverRunDraft: string;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'inspector';
      readonly resourceKind: ResourceInspectorModalKind;
      title: string;
      subtitle?: string | undefined;
      emptyMessage: string;
      primaryHint?: string | undefined;
      deleteHint?: string | undefined;
      items: ResourceInspectorItem[];
      query: string;
      selectedIndex: number;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'setup';
      topicIndex: number;
      selectedIndex: number;
      fieldsByTopic: Record<OnboardingTopic, OnboardingField[]>;
    }
  | {
      readonly kind: 'settings';
      entries: SettingsModalEntry[];
      query: string;
      selectedIndex: number;
      topicIndex: number;
      focusRegion: 'topics' | 'rows';
      statusNotice?: string | undefined;
      pendingYoloConfirm?: boolean | undefined;
      providers?: ReadonlyArray<{ readonly id: string; readonly configured: boolean }> | undefined;
      decisionModelAvailable?: boolean | undefined;
      mcpServerCount?: number | undefined;
      modulesEnabled?: number | undefined;
      modulesTotal?: number | undefined;
    }
  | {
      readonly kind: 'autonomy';
      selectedIndex: number;
      confirmingYolo: boolean;
      decisionModelAvailable?: boolean | undefined;
      fallbackActive?: boolean | undefined;
      fallbackReason?: string | undefined;
    }
  | {
      readonly kind: 'theme';
      themes: readonly TuiThemePalette[];
      originalThemeId: string;
      selectedIndex: number;
    }
  | {
      readonly kind: 'sessions';
      sessions: SessionModalEntry[];
      query: string;
      selectedIndex: number;
    }
  | {
      readonly kind: 'modules';
      modules: ModuleModalEntry[];
      query: string;
      selectedIndex: number;
      statusNotice?: string | undefined;
    };

type TranscriptBlock =
  | { readonly kind: 'lines'; readonly lines: readonly string[]; renderedCount: number; readonly streamSegmentId?: number | undefined }
  | { readonly kind: 'markdown'; readonly source: string; renderedCount: number; readonly streamSegmentId?: number | undefined };

export interface FullScreenTuiController {
  readonly getLastFrame: () => ScreenFrame | null;
  readonly feedInput: (raw: string) => void;
  readonly openWorkspaceModal: (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => Promise<void>;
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
  readonly initialAutonomyLevel?: AutonomyLevel | undefined;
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
      readonly getTheme: () => TuiThemePalette;
      readonly setThemeId: (id: string) => void;
      readonly getModeOverride: () => PermissionMode | undefined;
      readonly setModeOverride: (m: PermissionMode | undefined) => void;
      readonly setAutonomyLevel: (lvl: AutonomyLevel, m?: PermissionMode) => void;
      readonly getAgentPaneOpen: () => boolean;
      readonly setAgentPaneOpen: (v: boolean) => void;
      readonly clearTranscript: () => void;
      readonly openPalette: () => Promise<void>;
      readonly openWorkspaceModal: (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => Promise<void>;
      readonly confirmAction: (title: string, detail?: string) => Promise<boolean>;
      readonly exitTui: () => void;
    },
  ) => Promise<void>;
  readonly initialPrompt?: string | undefined;
  readonly onSessionChanged?: ((id: string) => void) | undefined;
  readonly onModeOverrideChanged?: ((mode: PermissionMode | undefined) => void) | undefined;
  readonly onAutonomyLevelChanged?: ((level: AutonomyLevel | undefined) => void) | undefined;
  readonly buildCmdContext?: (() => SlashCommandContext) | undefined;
  /** Optional testable I/O hooks (defaulting to `process.stdout`/`process.stdin`). */
  readonly writeStdout?: ((ansi: string) => void) | undefined;
  readonly getSize?: (() => { readonly cols: number; readonly rows: number }) | undefined;
  readonly subscribeStdin?: ((listener: (chunk: string) => void) => () => void) | undefined;
  readonly paletteProbeTimeoutMs?: number | undefined;
  readonly onReadyController?: ((ctrl: FullScreenTuiController) => void) | undefined;
}

/**
 * Fixed-point VT500 sanitizer preserving non-concealing SGR colors (`\x1b[...m`)
 * and validated OSC 8 hyperlinks while blocking nested escape smuggling, conceal (`\x1b[8m`),
 * private CSI (`\x1b[>4;2m`), DCS/PM/SOS/APC, unterminated OSC, C0/C1 controls, and bidi overrides.
 */
export function sanitizeTranscriptAnsi(raw: string): string {
  return sanitizeStyledAnsi(raw);
}

function formatCopyReceipt(outcome: CopyOutcome, label: string): string {
  if (outcome === 'copied') return `Copied ${label} to clipboard`;
  if (outcome === 'sent') return `Sent ${label} to terminal clipboard (OSC 52)`;
  return `Clipboard copy failed for ${label} — no clipboard tool or TTY available`;
}

function extractTranscriptActionBlocks(blocks: readonly TranscriptBlock[]): Array<{ readonly id: string; readonly kind: 'code' | 'prose'; readonly label: string; readonly ext: string; readonly content: string }> {
  const out: Array<{ readonly id: string; readonly kind: 'code' | 'prose'; readonly label: string; readonly ext: string; readonly content: string }> = [];
  let seq = 0;
  for (const blk of blocks) {
    if (blk.kind !== 'markdown' || !blk.source.trim()) continue;
    seq += 1;
    const firstLine = blk.source.trim().split('\n', 1)[0]?.replace(/\s+/g, ' ').slice(0, 60) || `Reply #${seq}`;
    out.push({ id: `prose:${seq}`, kind: 'prose', label: `Assistant reply #${seq}: ${firstLine}`, ext: 'md', content: blk.source });
    const fenceRe = /```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g;
    let m: RegExpExecArray | null;
    let codeSeq = 0;
    while ((m = fenceRe.exec(blk.source)) !== null) {
      codeSeq += 1;
      const lang = (m[1] || 'txt').toLowerCase();
      const body = m[2] ?? '';
      if (!body.trim()) continue;
      const preview = body.trim().split('\n', 1)[0]?.slice(0, 48) || lang;
      out.push({ id: `code:${seq}:${codeSeq}`, kind: 'code', label: `Code block (${lang}): ${preview}`, ext: lang === 'typescript' ? 'ts' : lang === 'javascript' ? 'js' : lang === 'python' ? 'py' : lang || 'txt', content: body });
    }
  }
  return out.reverse();
}

const DATA_IMAGE_INLINE_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]{16,})/g;

/**
 * Never write raw Kitty/iTerm2 sequences or base64 image payloads out-of-band into an
 * alt-screen compositor; replace inline `data:image/...;base64,...` URIs with sanitized
 * `[Image: <alt>]` placeholders instead.
 */
function replaceInlineDataImages(rawDetail: string, fallbackLabel: string): string {
  return rawDetail.includes('data:image/')
    ? rawDetail.replace(DATA_IMAGE_INLINE_RE, () => `[Image: ${sanitizeImageAlt(fallbackLabel)}]`)
    : rawDetail;
}

/**
 * Safely read a saved bookmark file inside `savedDir` (which legitimately resides under
 * `~/.goodvibes/next/saved-blocks`, so `assertWithinWorkspace` must NOT be used on it).
 * Rejects `..` escapes, absolute escapes, symlinks along any segment, and non-regular files.
 */
export function readSafeSavedBookmarkFile(savedDir: string, savedPath: string): string {
  const declaredDir = resolve(savedDir);
  const declaredTarget = resolve(declaredDir, savedPath);
  const relFromDeclared = relative(declaredDir, declaredTarget);
  if (!relFromDeclared || relFromDeclared.startsWith('..') || isAbsolute(relFromDeclared)) {
    throw new Error('Bookmark path escapes saved-blocks directory');
  }
  const dirReal = realpathSync(declaredDir);
  const segments = relFromDeclared.split(sep).filter(Boolean);
  let cur = dirReal;
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new Error('Bookmark path contains invalid traversal segment');
    }
    cur = join(cur, seg);
    const lst = lstatSync(cur);
    if (lst.isSymbolicLink()) {
      throw new Error('Bookmark path must not traverse or target a symlink');
    }
  }
  const finalStat = lstatSync(cur);
  if (!finalStat.isFile()) {
    throw new Error('Bookmark path must be a regular file');
  }
  const targetReal = realpathSync(cur);
  const relReal = relative(dirReal, targetReal);
  if (!relReal || relReal.startsWith('..') || isAbsolute(relReal)) {
    throw new Error('Bookmark realpath escapes saved-blocks directory');
  }
  return readFileSync(targetReal, 'utf8');
}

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
  let explicitAutonomyOverride: AutonomyLevel | undefined = deps.initialAutonomyLevel;
  let sawSettingsUpdate = false;
  let fleetPaneOpen = deps.initialAgentPaneOpen;
  let showThinking = deps.verbose;
  let showUsage = !deps.quiet;
  let statusMessage: string | undefined;
  let statusClearTimer: ReturnType<typeof setTimeout> | null = null;
  let escapeFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingYoloConfirmUntil = 0;

  const liveHistory = [...deps.initialHistory];
  const composer = new ComposerBuffer(liveHistory);
  const decoder = new TerminalInputDecoder();
  const deltaDedup = new StreamingDeltaDeduplicator();
  const pasteGuard = createPasteBurstGuard();
  const syntaxHighlighter = new SyntaxHighlighter();
  const selection = new SelectionManager();
  let kbSelCursor: { row: number; col: number } | null = null;
  const bookmarks = new BookmarkStore(join(dataDir, 'bookmarks.json'), join(dataDir, 'saved-blocks'));
  const foldStore = new WorkTreeFoldStore(join(dataDir, 'worktree-folds.json'));
  const workTreeFocus = new WorkTreeFocusController();
  const hydrateSessionFolds = (sessionId: string): void => {
    workTreeFocus.resetFolds();
    for (const [key, val] of Object.entries(foldStore.loadForSession(sessionId))) {
      if (key.startsWith('fold:')) workTreeFocus.setFolded(key.slice(5), val);
      else workTreeFocus.setExpanded(key, val);
    }
  };
  const persistSessionFolds = (sessionId: string): void => {
    const folds: Record<string, boolean> = {};
    for (const id of workTreeFocus.getExpandedIds()) folds[id] = true;
    for (const id of workTreeFocus.getFoldedIds()) folds[`fold:${id}`] = true;
    for (const id of workTreeFocus.getUnfoldedIds()) folds[`fold:${id}`] = false;
    try { foldStore.saveForSession(sessionId, folds); } catch { /* ignore */ }
  };
  hydrateSessionFolds(activeSessionId);

  const workTreeEvents: LaneEvent[] = [];
  let workTreeEventSeq = 0;
  const pushWorkTreeEvent = (ev: LaneEvent): number => {
    workTreeEvents.push(ev);
    if (workTreeEvents.length > MAX_WORK_TREE_EVENTS) {
      const overflow = workTreeEvents.length - MAX_WORK_TREE_EVENTS;
      workTreeEvents.splice(0, overflow);
      // Adjust tracked bead indices after trimming old events
      for (const info of activeTools.values()) {
        info.beadIndex -= overflow;
      }
    }
    return workTreeEvents.length - 1;
  };
  const childSessionLanes = new Map<string, { readonly lane: string; readonly title: string }>();
  const sessionTouchedPaths = new Set<string>();
  let cachedWorkTree: PaintedWorkTree = { lines: [], blocks: [] };
  const compactionHistory: CompactionHistoryEntry[] = [];
  const keybindings = new KeybindingsManager(join(dataDir, 'keybindings.json'));
  // Register composer & scroll navigation actions in KeybindingsManager so user rebindings work
  keybindings.registerContext({
    id: 'composer',
    title: 'Composer & Navigation',
    global: true,
    actions: [
      { id: 'composer.line-start', label: 'Move to line start', defaultBindings: ['ctrl+a', 'home'] },
      { id: 'composer.line-end', label: 'Move to line end', defaultBindings: ['ctrl+e', 'end'] },
      { id: 'composer.undo', label: 'Undo composer edit', defaultBindings: ['ctrl+z'] },
      { id: 'composer.word-left', label: 'Move word left', defaultBindings: ['alt+b', 'alt+left', 'ctrl+left'] },
      { id: 'composer.word-right', label: 'Move word right', defaultBindings: ['alt+f', 'alt+right', 'ctrl+right'] },
      { id: 'scroll.page-up', label: 'Scroll transcript page up', defaultBindings: ['pageup'] },
      { id: 'scroll.page-down', label: 'Scroll transcript page down', defaultBindings: ['pagedown', 'alt+down'] },
      { id: 'scroll.bottom', label: 'Scroll transcript to bottom', defaultBindings: ['ctrl+end'] },
      { id: 'scroll.top', label: 'Scroll transcript to top', defaultBindings: ['ctrl+home'] },
      { id: 'blocks.actions', label: 'Open transcript block actions', defaultBindings: ['alt+a'] },
    ],
  });
  let probedPalette: TerminalPalette | undefined;

  const baseCaps = probeTermCaps(process.stdout.isTTY ? process.stdout : undefined, process.env);
  const compositor = new TuiCompositor(
    writeStdout,
    getSize,
    deps.noColor ? { ...baseCaps, capability: 'none' } : baseCaps,
  );

  const transcriptBlocks: TranscriptBlock[] = [];
  const transcriptLines: string[] = [];
  let thinkingPartialLine = '';
  let turnHadAnyStreamedDelta = false;
  let turnActive = false;
  let pendingTurnUsage: { readonly inputTokens: number; readonly outputTokens: number; readonly costUsd?: number | undefined } | null = null;
  let activeStreamSegmentId: number | null = null;
  let streamSegmentSeq = 0;
  let streamedRawMarkdown = '';
  const activeTools = new Map<string, { toolName: string; arg: string; label: string; lane: string; startedAt: number; beadIndex: number }>();
  const clearLaneTools = (lane: string): void => {
    for (const [callId, info] of activeTools) {
      if (info.lane === lane) {
        activeTools.delete(callId);
      }
    }
  };

  const getTheme = (): TuiThemePalette =>
    deps.getEffectiveTheme(themeId, probedPalette?.background ? probedPalette.mode : undefined);
  // In full-screen alt-screen compositor mode, NEVER write raw out-of-band Kitty/iTerm2 escape sequences
  // directly to stdout (doing so scrolls/corrupts the alt-screen buffer and desyncs `frontBuffer`).
  // Markdown already renders sanitized `[Image: <alt>]` placeholders inside the composited cell grid.
  const mdStream = new StreamingMarkdownRenderer(getTheme, undefined, {
    syntaxHighlighter,
    inlineImages: false,
  });

  const pushRenderedLines = (raw: string, isError = false): string[] => {
    const theme = getTheme();
    const normalized = sanitizeTranscriptAnsi(raw).replace(/\r\n?/g, '\n');
    const pieces = normalized.split('\n');
    if (pieces.length > 1 && pieces[pieces.length - 1] === '') pieces.pop();
    return pieces.map((piece) => (isError ? ansiWrap(theme.danger, piece) : piece));
  };

  const pruneTranscriptOverflow = (): void => {
    if (transcriptLines.length > MAX_TRANSCRIPT_LINES) {
      let excess = transcriptLines.length - MAX_TRANSCRIPT_LINES;
      transcriptLines.splice(0, excess);
      while (excess > 0 && transcriptBlocks.length > 0) {
        const oldest = transcriptBlocks[0]!;
        const count = oldest.kind === 'lines' ? oldest.lines.length : oldest.renderedCount;
        if (count <= excess && transcriptBlocks.length > 1) {
          transcriptBlocks.shift();
          excess -= count;
        } else if (oldest.kind === 'lines') {
          const remaining = oldest.lines.slice(excess);
          transcriptBlocks[0] = { ...oldest, lines: remaining, renderedCount: remaining.length };
          excess = 0;
        } else {
          const remainingCount = Math.max(0, count - excess);
          const materialized = transcriptLines.slice(0, remainingCount);
          transcriptBlocks[0] = { kind: 'lines', lines: materialized, renderedCount: materialized.length };
          excess = 0;
        }
      }
    }
    if (transcriptBlocks.length > MAX_TRANSCRIPT_LINES) {
      transcriptBlocks.splice(0, transcriptBlocks.length - MAX_TRANSCRIPT_LINES);
    }
  };

  const rebuildTranscriptLines = (): void => {
    const theme = getTheme();
    const cols = Math.max(40, getSize().cols - 4);
    transcriptLines.length = 0;
    for (const blk of transcriptBlocks) {
      if (blk.kind === 'lines') {
        blk.renderedCount = blk.lines.length;
        transcriptLines.push(...blk.lines);
      } else {
        // Omit `onInlineImage` on rebuilds so historical images are NEVER re-emitted on repaints/WASM upgrades
        const rendered = renderMarkdownAnsi(blk.source, theme, cols, {
          syntaxHighlighter,
          inlineImages: false,
        });
        const renderedLines = pushRenderedLines(rendered);
        blk.renderedCount = renderedLines.length;
        transcriptLines.push(...renderedLines);
      }
    }
    pruneTranscriptOverflow();
  };

  const appendTextToTranscript = (raw: string, isError = false, streamSegmentId?: number): void => {
    const lines = pushRenderedLines(raw, isError);
    transcriptBlocks.push({
      kind: 'lines',
      lines,
      renderedCount: lines.length,
      ...(streamSegmentId !== undefined ? { streamSegmentId } : {}),
    });
    transcriptLines.push(...lines);
    pruneTranscriptOverflow();
  };

  /** Replace ONLY the blocks tagged with `segId` in-place so `[usage: ...]` and other non-stream blocks are preserved. */
  const commitStreamedSegment = (segId: number, markdownSource: string): void => {
    const firstIdx = transcriptBlocks.findIndex((b) => b.streamSegmentId === segId);
    const kept = transcriptBlocks.filter((b) => b.streamSegmentId !== segId);
    transcriptBlocks.length = 0;
    transcriptBlocks.push(...kept);
    if (markdownSource.length > 0) {
      const insertAt = firstIdx >= 0 ? Math.min(firstIdx, transcriptBlocks.length) : transcriptBlocks.length;
      transcriptBlocks.splice(insertAt, 0, { kind: 'markdown', source: markdownSource, renderedCount: 0 });
    }
    rebuildTranscriptLines();
  };

  const appendMarkdownBlock = (markdownSource: string): void => {
    const theme = getTheme();
    const cols = Math.max(40, getSize().cols - 4);
    const rendered = renderMarkdownAnsi(markdownSource, theme, cols, {
      syntaxHighlighter,
      inlineImages: false,
    });
    const lines = pushRenderedLines(rendered);
    transcriptBlocks.push({ kind: 'markdown', source: markdownSource, renderedCount: lines.length });
    transcriptLines.push(...lines);
    pruneTranscriptOverflow();
  };

  const appendStyledLines = (raw: string, styleLine: (line: string) => string): void => {
    const clean = stripAllAnsi(raw).replace(/\r\n?/g, '\n');
    const lines = clean.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const styled = lines.map(styleLine);
    transcriptBlocks.push({ kind: 'lines', lines: styled, renderedCount: styled.length });
    transcriptLines.push(...styled);
    pruneTranscriptOverflow();
  };

  // Re-render markdown blocks whenever async `web-tree-sitter` WASM finishes parsing!
  const unsubSyntax = syntaxHighlighter.onReady(() => {
    rebuildTranscriptLines();
    renderNow();
  });

  const hydrateSessionTranscript = (sessionId: string): void => {
    workTreeFocus.leaveFocus();
    selection.clear();
    kbSelCursor = null;
    transcriptBlocks.length = 0;
    transcriptLines.length = 0;
    workTreeEvents.length = 0;
    const initialMessages = client.getState().messagesBySession[sessionId] ?? [];
    const theme = getTheme();
    const { cols } = getSize();
    for (const m of initialMessages) {
      if (m.role === 'user') {
        const cardLines = renderUserMessageCard(m.content, cols, theme, deps.noColor);
        for (const l of cardLines) appendTextToTranscript(l);
      } else if (m.role === 'assistant' && m.content) {
        appendMarkdownBlock(m.content);
        appendTextToTranscript('');
      }
    }
  };

  hydrateSessionTranscript(activeSessionId);

  let modal: CompositorModalState | null = null;
  let activeWorkspaceModal: ActiveWorkspaceModal | null = null;
  let modalResolve: ((picked: PickerItem | null) => void) | null = null;
  let search: CompositorSearchState = { active: false, query: '', matchIndex: 0 };
  let slashCompletionIndex = 0;
  let autonomyFallbackActive = false;
  let gitDirty = false;
  let lastSlashQuery = '';
  let turnStartedAt: number | null = null;
  let activeToolThrobber: string | undefined;

  const refreshGitDirty = (): void => {
    void client.call<{ files?: Array<unknown> }>('git.status', { cwd })
      .then((res) => {
        if (closed) return;
        const nextDirty = (res?.files?.length ?? 0) > 0;
        if (nextDirty !== gitDirty) {
          gitDirty = nextDirty;
          renderNow();
        }
      })
      .catch(() => {});
  };

  const refreshAutonomyFallback = (): void => {
    void client.call<{ fallbackActive?: boolean }>('autonomy.get', {})
      .then((res) => {
        if (closed) return;
        const next = Boolean(res?.fallbackActive);
        if (next !== autonomyFallbackActive) {
          autonomyFallbackActive = next;
          renderNow();
        }
      })
      .catch(() => {});
  };

  const getActiveSlashCompletions = (): SlashCompletionOverlayState | undefined => {
    if (modal || activeWorkspaceModal || search.active) return undefined;
    const raw = composer.getDisplayText();
    if (raw.includes('\n')) return undefined;
    // 1. Slash command autocomplete when composer starts with `/` (no space)
    if (raw.startsWith('/') && !raw.includes(' ')) {
      const partial = raw.slice(1).toLowerCase();
      let pool: SlashCommandDef[];
      if (partial.length === 0) {
        pool = commands.filter((c) => CORE_SLASH_COMMANDS.has(c.name));
      } else {
        const scoreName = (c: SlashCommandDef): number => {
          const name = c.name.toLowerCase();
          const aliases = (c.aliases ?? []).map((a) => a.toLowerCase());
          if (name === partial) return 1000;
          if (aliases.includes(partial)) return 900;
          if (name.startsWith(partial)) return 800 - Math.min(name.length, 50);
          if (aliases.some((a) => a.startsWith(partial))) return 700 - Math.min(name.length, 50);
          if (name.includes(partial)) return 500 - Math.min(name.length, 50);
          return 0;
        };
        pool = commands
          .map((c) => ({ c, score: scoreName(c) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .map((x) => x.c);
        // Only fall back to summary text if zero command names or aliases match
        if (pool.length === 0) {
          pool = commands.filter((c) => c.summary.toLowerCase().includes(partial));
        }
      }
      if (pool.length === 0) return undefined;
      if (raw !== lastSlashQuery) {
        slashCompletionIndex = 0;
        lastSlashQuery = raw;
      }
      const items = pool.slice(0, 12).map((c) => ({ command: c.name, summary: c.summary }));
      const selectedIndex = Math.max(0, Math.min(items.length - 1, slashCompletionIndex));
      return { items, selectedIndex };
    }
    // 2. `@file` workspace picker popup (`main:file-picker-overlay.ts`)
    const atMatch = /(?:^|\s)@([A-Za-z0-9._/-]*)$/.exec(raw);
    if (atMatch) {
      const partial = atMatch[1] ?? '';
      const files = completeAtFileCandidates(partial, cwd).slice(0, 10);
      if (files.length === 0) return undefined;
      if (raw !== lastSlashQuery) {
        slashCompletionIndex = 0;
        lastSlashQuery = raw;
      }
      const items = files.map((f) => ({ command: `@${f}`, summary: 'attach workspace file' }));
      const selectedIndex = Math.max(0, Math.min(items.length - 1, slashCompletionIndex));
      return { items, selectedIndex };
    }
    return undefined;
  };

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
    const st = client.getState();
    const effectiveMode = activeModeOverride ?? st.permissionMode;
    if (explicitAutonomyOverride && autonomyLevelToPermissionMode(explicitAutonomyOverride) === effectiveMode) {
      return explicitAutonomyOverride;
    }
    if (activeModeOverride !== undefined) {
      return permissionModeToAutonomyLevel(activeModeOverride);
    }
    return st.autonomyLevel ?? permissionModeToAutonomyLevel(effectiveMode);
  };

  let closed = false;
  let spinnerInterval: ReturnType<typeof setInterval> | null = null;

  const syncSpinner = (): void => {
    const yoloModalAnimating =
      (activeWorkspaceModal?.kind === 'autonomy' && activeWorkspaceModal.selectedIndex === AUTONOMY_LEVELS.indexOf('yolo'))
      || (activeWorkspaceModal?.kind === 'settings' && getCurrentAutonomyLevel() === 'yolo');
    const running = isTurnRunning() || yoloModalAnimating;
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

  const getContextInspectorData = (): {
    readonly contextWindow: number;
    readonly systemTokens: number;
    readonly toolSchemaTokens: number;
    readonly messages: readonly { readonly role: 'system' | 'user' | 'assistant' | 'tool'; readonly label: string; readonly tokens: number }[];
    readonly warnCompact: boolean;
  } => {
    const msgs = client.getState().messagesBySession[activeSessionId] ?? [];
    const cur = getActiveSession();
    const contextWindow = cur.model?.includes('claude') ? 200_000 : cur.model?.includes('gemini') ? 1_000_000 : 128_000;
    const systemTokens = 1_200;
    const toolSchemaTokens = deps.toolCount * 110;
    const messages = msgs.map((m) => ({
      role: m.role,
      label: m.content.replace(/\s+/g, ' ').slice(0, 72) || '(empty)',
      tokens: Math.max(1, Math.ceil(m.content.length / 4)),
    }));
    const totalMsgTokens = messages.reduce((a, m) => a + m.tokens, 0);
    const totalTokens = systemTokens + toolSchemaTokens + totalMsgTokens;
    const pct = contextWindow > 0 ? (totalTokens / contextWindow) * 100 : 0;
    return { contextWindow, systemTokens, toolSchemaTokens, messages, warnCompact: pct >= 80 };
  };

  const buildWorkspaceModalLayer = (wm: ActiveWorkspaceModal): CompositorModalState => {
    const { cols, rows } = getSize();
    const theme = getTheme();
    const isLight = isLightTuiTheme(theme);
    const tokens = getThemeTokens(theme);
    if (wm.kind === 'context') {
      const ctxData = getContextInspectorData();
      const layer = buildContextInspectorModal({
        cols,
        rows,
        contextWindow: ctxData.contextWindow,
        systemTokens: ctxData.systemTokens,
        toolSchemaTokens: ctxData.toolSchemaTokens,
        scrollBack: wm.scrollBack,
        messages: ctxData.messages,
        isLight,
        tokens,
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
        tokens,
      });
      return { kind: 'surface', title: 'Compaction Preview & History', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'changes') {
      const layer = buildChangesModal({
        cols,
        rows,
        scope: wm.scope,
        files: wm.files,
        selectedIndex: wm.selectedIndex,
        diffScrollOffset: wm.diffScrollOffset,
        recentCommits: wm.recentCommits,
        ...(wm.commentMode ? { commentDraft: wm.commentDraft } : {}),
        ...(wm.commitMode ? { commitDraft: wm.commitDraft } : {}),
        ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
        isLight,
        tokens,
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
        tokens,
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
        ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
        form: { ...wm.form, focusedField: wm.formField, ...(wm.editingId ? { editingId: wm.editingId } : {}) },
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'MCP Workspace', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'model') {
      const layer = buildModelWorkspaceModal({
        cols,
        rows,
        models: wm.models,
        providerNames: wm.providerNames,
        selectedProvider: wm.selectedProvider,
        query: wm.query,
        categoryFilter: wm.categoryFilter,
        availableOnly: wm.availableOnly,
        groupBy: wm.groupBy,
        selectedIndex: wm.selectedIndex,
        refreshing: wm.refreshing,
        ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
        fetchedAt: wm.fetchedAt,
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'Model Workspace', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'providers') {
      const layer = buildProvidersModal({
        cols,
        rows,
        providers: wm.providers,
        query: wm.query,
        filter: wm.filter,
        selectedIndex: wm.selectedIndex,
        mode: wm.mode,
        keyDraft: wm.keyDraft,
        codeDraft: wm.codeDraft,
        oauthInfo: wm.oauthInfo,
        refreshing: wm.refreshing,
        ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'Providers & Auth', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'drivers') {
      const layer = buildDriversModal({
        cols,
        rows,
        drivers: wm.drivers,
        selectedIndex: wm.selectedIndex,
        ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'Agent Drivers & Harnesses', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'permissions') {
      const layer = buildPermissionsModal({
        cols,
        rows,
        tab: wm.tab,
        permissionMode: activeModeOverride ?? client.getState().permissionMode,
        rules: wm.rules,
        neverRun: wm.neverRun,
        exposures: wm.exposures,
        selectedIndex: wm.selectedIndex,
        addingNeverRun: wm.addingNeverRun,
        neverRunDraft: wm.neverRunDraft,
        ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'Permissions & Safety', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'inspector') {
      const layer = buildResourceInspectorModal({
        cols,
        rows,
        title: wm.title,
        subtitle: wm.subtitle,
        emptyMessage: wm.emptyMessage,
        primaryHint: wm.primaryHint,
        deleteHint: wm.deleteHint,
        items: wm.items,
        query: wm.query,
        selectedIndex: wm.selectedIndex,
        ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
        isLight,
        tokens,
      });
      return { kind: 'surface', title: wm.title, query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'settings') {
      const ctxData = getContextInspectorData();
      const usedTok = ctxData.systemTokens + ctxData.toolSchemaTokens + ctxData.messages.reduce((sum, m) => sum + m.tokens, 0);
      const curSess = getActiveSession();
      const st = client.getState();
      const liveContext: SettingsLiveContext = {
        autonomyLevel: getCurrentAutonomyLevel(),
        fallbackActive: autonomyFallbackActive,
        decisionModelAvailable: wm.decisionModelAvailable,
        spinnerTick: compositor.getSpinnerTick(),
        providers: wm.providers,
        activeTheme: theme,
        contextUsedTokens: usedTok,
        contextWindow: ctxData.contextWindow,
        gitBranch: curSess.branchName,
        gitDirty,
        sessionCount: st.sessions.length,
        mcpServerCount: wm.mcpServerCount,
        modulesEnabled: wm.modulesEnabled,
        modulesTotal: wm.modulesTotal,
        version: deps.cliVersion,
        connectionLabel: st.connection === 'connected' ? 'daemon connected' : 'local mode',
      };
      const layer = buildSettingsModal({
        cols,
        rows,
        entries: wm.entries,
        query: wm.query,
        selectedIndex: wm.selectedIndex,
        topicIndex: wm.topicIndex,
        focusRegion: wm.focusRegion,
        ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
        liveContext,
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'Settings', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'autonomy') {
      const layer = buildAutonomyModal({
        cols,
        rows,
        currentLevel: getCurrentAutonomyLevel(),
        selectedIndex: wm.selectedIndex,
        confirmingYolo: wm.confirmingYolo,
        decisionModelAvailable: wm.decisionModelAvailable,
        fallbackActive: wm.fallbackActive,
        fallbackReason: wm.fallbackReason,
        spinnerTick: compositor.getSpinnerTick(),
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'Autonomy Slider', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'theme') {
      const layer = buildThemePickerModal({
        cols,
        rows,
        themes: wm.themes,
        activeThemeId: themeId,
        selectedIndex: wm.selectedIndex,
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'Theme Picker', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'sessions') {
      const layer = buildSessionPickerModal({
        cols,
        rows,
        sessions: wm.sessions,
        activeSessionId,
        query: wm.query,
        selectedIndex: wm.selectedIndex,
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'Sessions', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
    }
    if (wm.kind === 'modules') {
      const layer = buildModulesModal({
        cols,
        rows,
        modules: wm.modules,
        query: wm.query,
        selectedIndex: wm.selectedIndex,
        ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
        isLight,
        tokens,
      });
      return { kind: 'surface', title: 'Opt-In Modules', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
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
      tokens,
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

    const isLight = isLightTuiTheme(theme);

    // Paint live multi-lane Work Tree ONLY when real tool beads or subagent lanes exist (never duplicate plain chat turns!)
    const hasWorkTreeActivity = workTreeEvents.some((e) => e.kind === 'bead' || e.kind === 'spawn' || e.kind === 'merge');
    if (hasWorkTreeActivity) {
      cachedWorkTree = paintWorkTree({
        events: workTreeEvents,
        width: cols,
        expandedIds: workTreeFocus.getExpandedIds(),
        foldedIds: workTreeFocus.getFoldedIds(),
        unfoldedIds: workTreeFocus.getUnfoldedIds(),
        uncappedIds: workTreeFocus.getUncappedIds(),
        focusedId: workTreeFocus.getFocusedId(),
        isLight,
      });
    } else {
      cachedWorkTree = { lines: [], blocks: [] };
    }

    const pendingPreview: string[] = [];
    if (thinkingPartialLine) {
      for (const seg of stripAllAnsi(thinkingPartialLine).replace(/\r\n?/g, '\n').split('\n')) {
        pendingPreview.push(ansiWrap(theme.muted, seg));
      }
    }
    for (const pending of mdStream.peekPendingLines()) {
      for (const seg of stripAllAnsi(pending).replace(/\r\n?/g, '\n').split('\n')) {
        pendingPreview.push(seg);
      }
    }
    const displayLines = pendingPreview.length > 0
      ? [...transcriptLines, ...pendingPreview]
      : transcriptLines;

    const effectivePermMode = activeModeOverride ?? st.permissionMode;
    const sessionMsgs = st.messagesBySession[activeSessionId] ?? [];
    const estTokens = sessionMsgs.reduce((acc, m) => acc + Math.ceil(m.content.length / 4), 0);
    const contextPercent = sessionMsgs.length > 0 ? Math.min(100, Math.max(1, Math.round((estTokens / 200_000) * 100))) : undefined;
    const slashCompletions = getActiveSlashCompletions();

    compositor.render({
      header: {
        driverId: cur.driverId,
        model: cur.model,
        permissionMode: effectivePermMode,
        autonomyLevel: getCurrentAutonomyLevel(),
        gitBranch: cur.branchName,
        gitDirty,
        activeFleetCount: st.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length,
        pendingApprovals: st.approvals.filter((a) => a.sessionId === activeSessionId).length,
        queuedCount: queued.length,
        turnRunning: isTurnRunning(),
        statusMessage,
        sessionTitle: cur.title,
        version: deps.cliVersion,
        where: st.connection === 'connected' ? 'daemon connected' : 'this computer',
        ...(contextPercent !== undefined ? { contextPercent } : {}),
        fallbackActive: autonomyFallbackActive,
        ...(isTurnRunning()
          ? {
              throbberText: activeToolThrobber ? `Running ${activeToolThrobber}` : 'Thinking…',
              throbberElapsedMs: turnStartedAt !== null ? Math.max(0, Date.now() - turnStartedAt) : 0,
            }
          : {}),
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
      slashCompletions,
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
              'bottom',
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

  let subscriptionPollTimer: ReturnType<typeof setInterval> | null = null;
  const stopSubscriptionPoll = (): void => {
    if (subscriptionPollTimer) {
      clearInterval(subscriptionPollTimer);
      subscriptionPollTimer = null;
    }
  };

  const closeModal = (picked: PickerItem | null): void => {
    stopSubscriptionPoll();
    if (activeWorkspaceModal?.kind === 'providers' && activeWorkspaceModal.mode === 'oauth-pending' && activeWorkspaceModal.oauthInfo?.flowId) {
      void client.call('auth.subscription.cancel', { flowId: activeWorkspaceModal.oauthInfo.flowId }).catch(() => {});
    }
    const resolver = modalResolve;
    activeWorkspaceModal = null;
    modal = null;
    modalResolve = null;
    pasteGuard.timestamps = [];
    pasteGuard.suspended = false;
    pasteGuard.hintShown = false;
    syncSpinner();
    renderNow();
    resolver?.(picked);
  };

  let modelCatalogLoadSeq = 0;

  type RpcModelCatalogItem = {
    readonly id: string;
    readonly bareModelName?: string | undefined;
    readonly provider: string;
    readonly displayName?: string | undefined;
    readonly family?: string | undefined;
    readonly pricingTier?: 'free' | 'paid' | 'subscription' | 'unknown' | undefined;
    readonly qualityTier?: 'frontier' | 'strong' | 'fast' | 'unknown' | undefined;
    readonly contextWindow?: number | undefined;
    readonly maxOutputTokens?: number | undefined;
    readonly inputPerMTok?: number | undefined;
    readonly outputPerMTok?: number | undefined;
    readonly capabilities?: {
      readonly toolCalling?: boolean | undefined;
      readonly reasoning?: boolean | undefined;
      readonly multimodal?: boolean | undefined;
    } | undefined;
    readonly source?: 'live' | 'models.dev' | 'cache' | 'builtin' | 'synthetic' | undefined;
    readonly listedAt?: number | undefined;
    readonly available: boolean;
    readonly synthetic?: {
      readonly canonicalId: string;
      readonly backendCount: number;
      readonly configuredBackendCount: number;
      readonly backends: readonly { readonly id: string; readonly provider: string; readonly available: boolean }[];
    } | undefined;
  };

  type RpcModelCatalogResponse = {
    readonly models: readonly RpcModelCatalogItem[];
    readonly fetchedAt?: number | null | undefined;
    readonly stale?: boolean | undefined;
    readonly refreshedProviders?: number | undefined;
    readonly modelsDevStatus?: string | undefined;
    readonly sources?: { readonly modelsDev?: number; readonly liveProviders?: number; readonly builtin?: number } | undefined;
  };

  const mapRpcModelToEntry = (m: RpcModelCatalogItem, curModel: string | undefined): ModelCatalogEntry => ({
    id: m.id,
    ...(m.bareModelName ? { bareModelName: m.bareModelName } : {}),
    provider: m.provider,
    ...(m.displayName ? { displayName: m.displayName } : {}),
    ...(m.family ? { family: m.family } : {}),
    ...(m.pricingTier ? { pricingTier: m.pricingTier } : {}),
    ...(m.qualityTier ? { qualityTier: m.qualityTier } : {}),
    ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
    ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
    ...(m.inputPerMTok !== undefined ? { inputPerMTok: m.inputPerMTok } : {}),
    ...(m.outputPerMTok !== undefined ? { outputPerMTok: m.outputPerMTok } : {}),
    ...(m.capabilities ? { capabilities: m.capabilities } : {}),
    ...(m.source ? { source: m.source } : {}),
    ...(m.listedAt !== undefined ? { listedAt: m.listedAt } : {}),
    ...(m.synthetic ? { synthetic: m.synthetic } : {}),
    available: m.available,
    ...(m.id === curModel ? { pinned: true } : {}),
  });

  const buildFallbackModelsFromProviders = async (): Promise<ModelCatalogEntry[]> => {
    const cat = await client.call<{
      providers: Array<{ id: string; displayName?: string; configured: boolean; localOnly?: boolean; defaultModels: string[] }>;
    }>('providers.list', {}).catch(() => ({ providers: [] }));
    const curModel = getActiveSession().model;
    const models: ModelCatalogEntry[] = [];
    for (const p of cat.providers) {
      for (const m of p.defaultModels) {
        models.push({
          id: m,
          provider: p.id,
          family: m.split(/[-/]/)[0] ?? p.id,
          pricingTier:
            p.id === 'openai-codex' || p.id === 'github-copilot' || p.id === 'qwen-token-plan' || p.id === 'xiaomi-token-plan' || p.id === 'zai-coding' || p.id === 'kimi-code' || p.id === 'opencode-go'
              ? 'subscription'
              : p.localOnly || p.id === 'ollama' || p.id === 'lm-studio' || p.id === 'lmstudio' || p.id === 'llama-cpp' || p.id === 'sglang' || p.id === 'vllm'
                ? 'free'
                : 'paid',
          qualityTier: m.includes('opus') || m.includes('pro') || m.includes('o3') || m.includes('gpt-5') ? 'frontier' : m.includes('mini') || m.includes('haiku') || m.includes('flash') ? 'fast' : 'strong',
          contextWindow: m.includes('claude') ? 200_000 : m.includes('gemini') ? 1_048_576 : m.includes('gpt-5') ? 400_000 : 128_000,
          source: 'builtin',
          available: p.configured,
          ...(m === curModel ? { pinned: true } : {}),
        });
      }
    }
    return models;
  };

  const discoverModelsViaLegacyRpcs = async (): Promise<{ models: ModelCatalogEntry[]; discoveredCount: number }> => {
    const provRes = await client.call<{
      providers: Array<{ id: string; displayName?: string; configured: boolean; localOnly?: boolean; defaultModels: string[] }>;
    }>('providers.list', {}).catch(() => ({ providers: [] }));
    const curModel = getActiveSession().model;
    const configuredProviders = provRes.providers.filter((p) => p.configured);
    const discoveredByProv = new Map<string, string[]>();
    let discoveredCount = 0;
    await Promise.all([
      ...configuredProviders.map(async (p) => {
        const res = await client.call<{ models?: string[] }>('providers.discoverModels', { providerId: p.id }).catch(() => null);
        if (res && Array.isArray(res.models) && res.models.length > 0) {
          discoveredByProv.set(p.id, res.models);
          discoveredCount += 1;
        }
      }),
      client.call<{ runtimes?: Array<{ id: string; reachable: boolean; models: string[] }> }>('providers.discoverLocal', { timeoutMs: 1200 })
        .then((loc) => {
          for (const rt of loc?.runtimes ?? []) {
            if (rt.reachable && Array.isArray(rt.models) && rt.models.length > 0) {
              discoveredByProv.set(rt.id, rt.models);
              discoveredCount += 1;
            }
          }
        })
        .catch(() => {}),
    ]);
    const models: ModelCatalogEntry[] = [];
    const seen = new Set<string>();
    for (const p of provRes.providers) {
      const liveIds = discoveredByProv.get(p.id) ?? [];
      const combined = [...new Set([...liveIds, ...p.defaultModels])];
      for (const raw of combined) {
        const qualified = raw.toLowerCase().startsWith(`${p.id.toLowerCase()}/`) ? raw : `${p.id}/${raw}`;
        const key = qualified.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const isLive = liveIds.includes(raw) || liveIds.includes(qualified);
        models.push({
          id: qualified,
          provider: p.id,
          family: qualified.split(/[-/]/)[1] ?? p.id,
          pricingTier:
            p.id === 'openai-codex' || p.id === 'github-copilot' || p.id === 'qwen-token-plan' || p.id === 'xiaomi-token-plan' || p.id === 'zai-coding' || p.id === 'kimi-code' || p.id === 'opencode-go'
              ? 'subscription'
              : p.localOnly || p.id === 'ollama' || p.id === 'lm-studio' || p.id === 'lmstudio' || p.id === 'llama-cpp' || p.id === 'sglang' || p.id === 'vllm'
                ? 'free'
                : 'paid',
          qualityTier: qualified.includes('opus') || qualified.includes('pro') || qualified.includes('o3') || qualified.includes('gpt-5') ? 'frontier' : qualified.includes('mini') || qualified.includes('haiku') || qualified.includes('flash') ? 'fast' : 'strong',
          contextWindow: qualified.includes('claude') ? 200_000 : qualified.includes('gemini') ? 1_048_576 : qualified.includes('gpt-5') ? 400_000 : 128_000,
          source: isLive ? 'live' : 'builtin',
          available: p.configured || isLive,
          ...(qualified === curModel ? { pinned: true } : {}),
        });
      }
    }
    return { models, discoveredCount };
  };

  const triggerModelWorkspaceRefresh = (
    wm: Extract<ActiveWorkspaceModal, { kind: 'model' }>,
    force: boolean,
  ): void => {
    const ticket = ++modelCatalogLoadSeq;
    wm.loadTicket = ticket;
    wm.refreshing = true;
    wm.statusNotice = force ? '⟳ Refreshing live models & models.dev…' : undefined;
    renderNow();
    void client.call<RpcModelCatalogResponse>('models.refresh', { force })
      .then(async (res) => {
        if (closed || activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
        const curModel = getActiveSession().model;
        if (res && Array.isArray(res.models) && res.models.length > 0) {
          wm.models = res.models.map((m) => mapRpcModelToEntry(m, curModel));
          wm.fetchedAt = res.fetchedAt ?? Date.now();
          wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, wm.models.length - 1));
          if (force) {
            const liveCount = res.refreshedProviders ?? 0;
            const mdTag = res.modelsDevStatus === 'fetched' || res.modelsDevStatus === 'not-modified' ? ' + models.dev' : '';
            wm.statusNotice = `✓ Refreshed ${wm.models.length.toLocaleString()} models (${liveCount} live provider${liveCount === 1 ? '' : 's'}${mdTag})`;
          }
          return;
        }
        // Running daemon may predate `models.refresh` — fall back to `providers.discoverModels` directly
        const fallback = await discoverModelsViaLegacyRpcs();
        if (closed || activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
        if (fallback.models.length > 0) {
          wm.models = fallback.models;
          wm.fetchedAt = Date.now();
        }
        if (force) {
          wm.statusNotice = fallback.discoveredCount > 0
            ? `✓ Discovered ${fallback.models.length} models (restart daemon for models.dev)`
            : 'Restart daemon to enable full models.dev live catalog';
        }
      })
      .catch(async (err) => {
        if (closed || activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
        const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
        if (msg.includes('unknown') || msg.includes('not found')) {
          const fallback = await discoverModelsViaLegacyRpcs();
          if (closed || activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
          if (fallback.models.length > 0) {
            wm.models = fallback.models;
            wm.fetchedAt = Date.now();
          }
          wm.statusNotice = fallback.discoveredCount > 0
            ? `✓ Discovered ${fallback.models.length} models (restart daemon for models.dev)`
            : 'Stale daemon: restart dev:daemon for live models.dev catalog';
          return;
        }
        if (force) wm.statusNotice = 'Offline or unavailable — using cached model catalog';
      })
      .finally(() => {
        if (closed || activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
        wm.refreshing = false;
        renderNow();
      });
  };

  const loadProvidersForModal = async (): Promise<ProviderModalEntry[]> => {
    const [provRes, catRes, drvRes] = await Promise.all([
      client.call<{
        providers: Array<{
          id: string;
          displayName: string;
          protocol?: string;
          defaultBaseUrl?: string;
          apiKeyEnv?: string;
          altApiKeyEnv?: string;
          configured: boolean;
          localOnly?: boolean;
          defaultModels: readonly string[];
        }>;
      }>('providers.list', {}).catch(() => ({ providers: [] })),
      client.call<RpcModelCatalogResponse>('models.catalog', {}).catch(() => null),
      client.call<{ drivers?: Array<{ id: string; displayName: string; installed: boolean; authenticated?: boolean; models?: readonly string[] }> }>('drivers.status', {}).catch(() => null),
    ]);
    const counts = new Map<string, number>();
    for (const m of (Array.isArray(catRes?.models) ? catRes.models : [])) {
      const k = m.provider.toLowerCase();
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const entries: ProviderModalEntry[] = provRes.providers.map((p) => {
      const subKind: SubscriptionAuthKind | undefined =
        p.id === 'openai-codex'
          ? 'openai-codex'
          : p.id === 'github-copilot'
            ? 'github-copilot'
            : undefined;
      return {
        id: p.id,
        displayName: p.displayName,
        ...(p.protocol ? { protocol: p.protocol } : {}),
        ...(p.defaultBaseUrl ? { defaultBaseUrl: p.defaultBaseUrl } : {}),
        ...(p.apiKeyEnv ? { apiKeyEnv: p.apiKeyEnv } : {}),
        ...(p.altApiKeyEnv ? { altApiKeyEnv: p.altApiKeyEnv } : {}),
        configured: p.configured,
        ...(p.localOnly ? { localOnly: true } : {}),
        ...(subKind ? { subscriptionProvider: subKind } : {}),
        defaultModels: p.defaultModels,
        modelCount: counts.get(p.id.toLowerCase()) ?? p.defaultModels.length,
      };
    });
    const claudeDrv = drvRes?.drivers?.find((d) => d.id === 'claude-code');
    if (claudeDrv && !entries.some((e) => e.id === 'claude-code')) {
      entries.push({
        id: 'claude-code',
        displayName: 'Claude Pro / Max Subscription (Claude Code)',
        configured: Boolean(claudeDrv.authenticated),
        subscriptionProvider: 'claude-code',
        defaultModels: claudeDrv.models && claudeDrv.models.length > 0 ? claudeDrv.models : ['anthropic/claude-opus-4-6', 'anthropic/claude-sonnet-4-6'],
        modelCount: claudeDrv.models?.length ?? 2,
      });
    }
    return entries;
  };

  const openUrlInBrowserBestEffort = (url: string | undefined): void => {
    if (!url || process.env['GOODVIBES_TEST_ISOLATED'] === '1') return;
    if (!/^https:\/\//i.test(url)) return;
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    try {
      launchDetachedCommand([opener, url], { cwd });
    } catch {
      // Best-effort browser open; URL is always shown in modal and copyable with Ctrl+Y
    }
  };

  const startSubscriptionAuthFlow = (
    wm: Extract<ActiveWorkspaceModal, { kind: 'providers' }>,
    subProvider: SubscriptionAuthKind,
  ): void => {
    stopSubscriptionPoll();
    wm.statusNotice = `Starting ${subProvider} OAuth subscription sign-in…`;
    wm.codeDraft = '';
    renderNow();
    void client.call<{
      flowId: string;
      provider: SubscriptionAuthKind;
      kind: 'pkce' | 'device-code' | 'harness';
      status: string;
      authorizationUrl?: string;
      verificationUri?: string;
      userCode?: string;
      localCallbackListening?: boolean;
      intervalSec?: number;
      expiresInSec?: number;
      message?: string;
    }>('auth.subscription.start', { provider: subProvider })
      .then((started) => {
        if (closed || activeWorkspaceModal !== wm) return;
        wm.mode = 'oauth-pending';
        wm.oauthInfo = {
          flowId: started.flowId,
          provider: started.provider,
          kind: started.kind,
          authorizationUrl: started.authorizationUrl,
          verificationUri: started.verificationUri,
          userCode: started.userCode,
          localCallbackListening: started.localCallbackListening,
          expiresInSec: started.expiresInSec,
          message: started.message,
        };
        wm.statusNotice = undefined;
        openUrlInBrowserBestEffort(started.authorizationUrl ?? started.verificationUri);
        renderNow();

        const pollMs = started.kind === 'device-code' ? Math.max(3_000, (started.intervalSec ?? 5) * 1000) : 1_500;
        let pollBusy = false;
        subscriptionPollTimer = setInterval(() => {
          if (pollBusy || closed || activeWorkspaceModal !== wm || wm.mode !== 'oauth-pending' || wm.oauthInfo?.flowId !== started.flowId) {
            if (closed || activeWorkspaceModal !== wm || wm.mode !== 'oauth-pending') stopSubscriptionPoll();
            return;
          }
          pollBusy = true;
          void client.call<{
            status: 'pending' | 'authorized' | 'error' | 'expired' | 'cancelled';
            message?: string;
            authorizationUrl?: string;
          }>('auth.subscription.status', { flowId: started.flowId })
            .then(async (st) => {
              if (closed || activeWorkspaceModal !== wm) return;
              if (st.authorizationUrl && wm.oauthInfo && !wm.oauthInfo.authorizationUrl) {
                wm.oauthInfo = { ...wm.oauthInfo, authorizationUrl: st.authorizationUrl };
                openUrlInBrowserBestEffort(st.authorizationUrl);
                renderNow();
              }
              if (st.status === 'authorized') {
                stopSubscriptionPoll();
                wm.mode = 'browse';
                wm.oauthInfo = undefined;
                wm.codeDraft = '';
                wm.providers = await loadProvidersForModal();
                wm.statusNotice = st.message ?? `✓ Signed in to ${subProvider}`;
                renderNow();
              } else if (st.status === 'error' || st.status === 'expired' || st.status === 'cancelled') {
                stopSubscriptionPoll();
                wm.mode = 'browse';
                wm.oauthInfo = undefined;
                wm.codeDraft = '';
                wm.statusNotice = st.message ?? `Sign-in ${st.status}`;
                renderNow();
              }
            })
            .catch(() => {})
            .finally(() => { pollBusy = false; });
        }, pollMs);
        (subscriptionPollTimer as unknown as { unref?: () => void }).unref?.();
      })
      .catch((err) => {
        if (closed || activeWorkspaceModal !== wm) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes('unknown') || msg.toLowerCase().includes('not found')) {
          wm.statusNotice = 'Restart dev:daemon to enable subscription OAuth login';
        } else {
          wm.statusNotice = `Sign-in error: ${msg}`;
        }
        renderNow();
      });
  };

  const callAutoEnableRpc = async <T>(
    moduleId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> => {
    try {
      return await client.call<T>(method, params);
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      if (msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found')) {
        await client.call('modules.setEnabled', { moduleId, enabled: true });
        return client.call<T>(method, params);
      }
      throw err;
    }
  };

  const loadResourceInspector = async (
    resourceKind: ResourceInspectorModalKind,
  ): Promise<{
    title: string;
    subtitle?: string | undefined;
    emptyMessage: string;
    primaryHint?: string | undefined;
    deleteHint?: string | undefined;
    items: ResourceInspectorItem[];
  }> => {
    switch (resourceKind) {
      case 'memory': {
        const res = await callAutoEnableRpc<{ memories: Array<{ id: string; title: string; content: string }> }>('mod-memory', 'memory.list', {}).catch(() => ({ memories: [] }));
        return {
          title: 'Persistent Memory',
          emptyMessage: 'No memories saved yet. Use /memory save <title> :: <content>.',
          deleteHint: 'delete',
          items: res.memories.map((m) => ({
            id: m.id,
            label: m.title,
            desc: m.id,
            status: 'ok' as const,
            detailLines: [m.content, '', `ID: ${m.id}`, 'Press Ctrl+D to delete this memory.'],
          })),
        };
      }
      case 'knowledge': {
        const res = await callAutoEnableRpc<{ nodes: Array<{ id: string; title: string; revision: number; body?: string }> }>('mod-knowledge', 'knowledge.search', { query: '' }).catch(() => ({ nodes: [] }));
        return {
          title: 'Knowledge Graph',
          emptyMessage: 'No knowledge nodes yet. Use /knowledge save <title> :: <body>.',
          deleteHint: 'delete',
          items: res.nodes.map((n) => ({
            id: n.id,
            label: n.title,
            desc: n.id,
            right: `rev ${n.revision}`,
            status: 'ok' as const,
            detailLines: [...(n.body ? [n.body, ''] : []), `Revision: ${n.revision}`, `ID: ${n.id}`, 'Press Ctrl+D to delete this node.'],
          })),
        };
      }
      case 'skills': {
        const res = await callAutoEnableRpc<{ skills: Array<{ id: string; name: string; description: string }> }>('mod-skills', 'skills.list', {}).catch(() => ({ skills: [] }));
        return {
          title: 'Workspace Skills',
          emptyMessage: 'No SKILL.md packages discovered. Press Ctrl+R to discover or run /skills discover.',
          primaryHint: 'read skill',
          items: res.skills.map((s) => ({
            id: s.id,
            label: s.name,
            desc: s.id,
            status: 'ok' as const,
            detailLines: [s.description || 'Workspace SKILL.md package', '', `ID: ${s.id}`, 'Press Enter to read full SKILL.md instructions.'],
          })),
        };
      }
      case 'hooks': {
        const res = await callAutoEnableRpc<{ hooks: Array<{ id: string; stage: string; toolPattern: string; action: string }> }>('mod-hooks', 'hooks.list', {}).catch(() => ({ hooks: [] }));
        return {
          title: 'Lifecycle Hooks',
          emptyMessage: 'No lifecycle hooks registered. Use /hooks add <stage> <pattern> <action> <msg>.',
          deleteHint: 'remove',
          items: res.hooks.map((h) => ({
            id: h.id,
            label: `${h.stage}: ${h.toolPattern}`,
            desc: h.action,
            right: h.stage,
            status: 'ok' as const,
            detailLines: [`Stage: ${h.stage}`, `Tool pattern: ${h.toolPattern}`, `Action: ${h.action}`, `ID: ${h.id}`, '', 'Press Ctrl+D to remove this hook.'],
          })),
        };
      }
      case 'workflows': {
        const res = await callAutoEnableRpc<{ workflows: Array<{ id: string; name: string }> }>('mod-workflows', 'workflows.list', {}).catch(() => ({ workflows: [] }));
        return {
          title: 'DAG Workflows',
          emptyMessage: 'No workflows defined yet.',
          primaryHint: 'run workflow',
          items: res.workflows.map((w) => ({
            id: w.id,
            label: w.name,
            desc: w.id,
            status: 'ok' as const,
            detailLines: [`Workflow ID: ${w.id}`, '', 'Press Enter to execute this workflow now.'],
          })),
        };
      }
      case 'schedules': {
        const res = await callAutoEnableRpc<{ schedules: Array<{ id: string; name: string; cron: string; enabled: boolean }> }>('mod-schedules', 'schedules.list', {}).catch(() => ({ schedules: [] }));
        return {
          title: 'Cron Schedules',
          emptyMessage: 'No cron schedules configured.',
          primaryHint: 'toggle on/off',
          deleteHint: 'delete',
          items: res.schedules.map((s) => ({
            id: s.id,
            label: s.name,
            desc: s.cron,
            right: s.enabled ? 'on' : 'off',
            status: s.enabled ? ('ok' as const) : ('off' as const),
            detailLines: [`Cron: ${s.cron}`, `Status: ${s.enabled ? 'enabled' : 'disabled'}`, `ID: ${s.id}`, '', 'Press Enter to toggle enabled state, or Ctrl+D to delete.'],
          })),
        };
      }
      case 'channels': {
        const res = await callAutoEnableRpc<{ profiles: Array<{ id: string; kind: string; label: string; enabled: boolean }> }>('mod-channels', 'channels.listProfiles', {}).catch(() => ({ profiles: [] }));
        return {
          title: 'Messaging Channels',
          emptyMessage: 'No messaging channels configured.',
          items: res.profiles.map((c) => ({
            id: c.id,
            label: c.label || c.id,
            desc: c.kind,
            right: c.enabled ? 'on' : 'off',
            status: c.enabled ? ('ok' as const) : ('off' as const),
            detailLines: [`Kind: ${c.kind}`, `ID: ${c.id}`, `Status: ${c.enabled ? 'enabled' : 'disabled'}`, '', 'Use /channels send <channelId> <message> to send a message.'],
          })),
        };
      }
      case 'templates': {
        const res = await callAutoEnableRpc<{ templates: Array<{ id: string; name: string; variables: readonly string[] }> }>('mod-templates', 'templates.list', {}).catch(() => ({ templates: [] }));
        return {
          title: 'Prompt Templates',
          emptyMessage: 'No prompt templates saved.',
          deleteHint: 'delete',
          items: res.templates.map((t) => ({
            id: t.id,
            label: t.name,
            desc: t.id,
            right: t.variables.length > 0 ? `${t.variables.length} vars` : 'static',
            status: 'ok' as const,
            detailLines: [
              `Variables: ${t.variables.length > 0 ? t.variables.join(', ') : 'none'}`,
              `ID: ${t.id}`,
              '',
              'Use /templates render <name> [k=v...] to render, or Ctrl+D to delete.',
            ],
          })),
        };
      }
      case 'browser': {
        const res = await callAutoEnableRpc<{ pages: Array<{ pageId: string; title: string; url: string }> }>('mod-browser', 'browser.list', {}).catch(() => ({ pages: [] }));
        return {
          title: 'Browser Pages',
          emptyMessage: 'No open browser pages. Use /browser open <url>.',
          deleteHint: 'close page',
          items: res.pages.map((p) => ({
            id: p.pageId,
            label: p.title || p.pageId,
            desc: p.url,
            status: 'ok' as const,
            detailLines: [`URL: ${p.url}`, `Page ID: ${p.pageId}`, '', 'Press Ctrl+D to close this browser page.'],
          })),
        };
      }
      case 'ssh': {
        const res = await callAutoEnableRpc<{ hosts: Array<{ id: string; label: string; username: string; host: string; port: number }> }>('mod-ssh', 'ssh.hosts.list', {}).catch(() => ({ hosts: [] }));
        return {
          title: 'SSH Hosts',
          emptyMessage: 'No SSH hosts registered.',
          items: res.hosts.map((h) => ({
            id: h.id,
            label: h.label || h.id,
            desc: `${h.username}@${h.host}:${h.port}`,
            status: 'ok' as const,
            detailLines: [`Host: ${h.username}@${h.host}:${h.port}`, `ID: ${h.id}`, '', 'Use /ssh exec <hostId> <command> to run a remote command.'],
          })),
        };
      }
      case 'cluster': {
        const res = await callAutoEnableRpc<{ nodes: Array<{ id: string; label: string; online: boolean; draining: boolean; loadScore: number }> }>('mod-cluster', 'cluster.listNodes', {}).catch(() => ({ nodes: [] }));
        return {
          title: 'Cluster Nodes',
          emptyMessage: 'No cluster worker nodes registered.',
          items: res.nodes.map((n) => ({
            id: n.id,
            label: n.label || n.id,
            desc: n.id,
            right: `load ${n.loadScore}`,
            status: n.online ? (n.draining ? ('warn' as const) : ('ok' as const)) : ('off' as const),
            detailLines: [`Status: ${n.online ? (n.draining ? 'online (draining)' : 'online') : 'stale'}`, `Load score: ${n.loadScore}`, `ID: ${n.id}`],
          })),
        };
      }
      case 'worktrees': {
        const res = await client.call<{ worktrees: Array<{ branch: string; path: string; isMain: boolean }> }>('git.worktree.list', { cwd }).catch(() => ({ worktrees: [] }));
        return {
          title: 'Git Worktrees',
          emptyMessage: 'No Git worktrees found.',
          deleteHint: 'remove',
          items: res.worktrees.map((w) => ({
            id: w.path,
            label: `${w.branch}${w.isMain ? ' (main)' : ''}`,
            desc: w.path,
            right: w.isMain ? 'main' : 'linked',
            status: w.isMain ? ('ok' as const) : ('warn' as const),
            detailLines: [`Branch: ${w.branch}`, `Path: ${w.path}`, '', w.isMain ? 'Primary worktree.' : 'Press Ctrl+D to remove this linked worktree.'],
          })),
        };
      }
      case 'work': {
        const res = await callAutoEnableRpc<{ contracts: Array<{ id: string; title: string; status: string }> }>('mod-contracts', 'contracts.list', {}).catch(() => ({ contracts: [] }));
        return {
          title: 'Work Contracts',
          emptyMessage: 'No autonomous work contracts yet. Use /work create <title> :: <goal>.',
          items: res.contracts.map((c) => ({
            id: c.id,
            label: c.title,
            desc: c.id,
            right: c.status,
            status: c.status === 'active' || c.status === 'completed' ? ('ok' as const) : ('warn' as const),
            detailLines: [`Status: ${c.status}`, `Contract ID: ${c.id}`],
          })),
        };
      }
      case 'checkpoints': {
        const cps = client.getState().checkpointsBySession[activeSessionId] ?? [];
        return {
          title: 'Git Checkpoints',
          emptyMessage: 'No checkpoints in active session. Run /checkpoint to save one.',
          primaryHint: 'restore',
          items: cps.map((cp) => ({
            id: cp.id,
            label: cp.label || cp.id,
            desc: cp.commitSha.slice(0, 8),
            right: new Date(cp.createdAt).toISOString().slice(11, 19),
            status: 'ok' as const,
            detailLines: [`Commit: ${cp.commitSha}`, `Ref: ${cp.refName}`, `ID: ${cp.id}`, '', 'Press Enter to restore workspace to this checkpoint.'],
          })),
        };
      }
    }
  };

  const openWorkspaceModal = async (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions): Promise<void> => {
    if (closed) return;
    if (modalResolve) {
      const prev = modalResolve;
      modalResolve = null;
      prev(null);
    }

    if (kind === 'help') {
      openShortcutsModal();
      return;
    }

    if (kind === 'autonomy') {
      const res = await client.call<{
        configuredLevel?: AutonomyLevel;
        effectiveLevel?: AutonomyLevel;
        decisionModelAvailable?: boolean;
        fallbackActive?: boolean;
        fallbackReason?: string;
      }>('autonomy.get', {}).catch(() => null);
      const curLvl = res?.configuredLevel ?? getCurrentAutonomyLevel();
      autonomyFallbackActive = Boolean(res?.fallbackActive);
      activeWorkspaceModal = {
        kind: 'autonomy',
        selectedIndex: Math.max(0, AUTONOMY_LEVELS.indexOf(curLvl)),
        confirmingYolo: false,
        decisionModelAvailable: res?.decisionModelAvailable,
        fallbackActive: res?.fallbackActive,
        fallbackReason: res?.fallbackReason,
      };
      syncSpinner();
      renderNow();
      return;
    }

    if (kind === 'theme') {
      const autoBase = deps.getEffectiveTheme('auto', probedPalette?.background ? probedPalette.mode : undefined);
      const autoEntry: TuiThemePalette = {
        ...autoBase,
        id: 'auto',
        name: `Auto (${probedPalette?.mode === 'light' ? 'Light' : 'Dark'} Terminal)`,
      };
      const themes: readonly TuiThemePalette[] = [autoEntry, ...getAllTuiThemes(dataDir)];
      const matchId = themeId === 'system' ? 'auto' : themeId;
      const idx = Math.max(0, themes.findIndex((t) => t.id === matchId));
      activeWorkspaceModal = {
        kind: 'theme',
        themes,
        originalThemeId: themeId,
        selectedIndex: idx,
      };
      renderNow();
      return;
    }

    if (kind === 'sessions') {
      const st = client.getState();
      const sessions: SessionModalEntry[] = st.sessions.map((s) => ({
        id: s.id,
        title: s.title,
        driverId: s.driverId,
        model: s.model,
        status: s.status,
        branchName: s.branchName,
        messageCount: (st.messagesBySession[s.id] ?? []).length,
        updatedAt: s.updatedAt,
      }));
      const curIdx = Math.max(0, sessions.findIndex((s) => s.id === activeSessionId));
      activeWorkspaceModal = {
        kind: 'sessions',
        sessions,
        query: '',
        selectedIndex: curIdx,
      };
      renderNow();
      return;
    }

    if (kind === 'modules') {
      const modRes = await client.call<{
        modules?: Array<{ id: string; name: string; category?: string; description?: string; enabled: boolean; builtIn?: boolean }>;
      }>('modules.list', {}).catch(() => ({ modules: [] }));
      const modules: ModuleModalEntry[] = (modRes.modules ?? [])
        .filter((m) => !m.builtIn)
        .map((m) => ({
          id: m.id,
          name: m.name,
          category: m.category ?? 'extension',
          description: m.description ?? m.name,
          enabled: m.enabled,
        }));
      activeWorkspaceModal = {
        kind: 'modules',
        modules,
        query: '',
        selectedIndex: 0,
      };
      renderNow();
      return;
    }

    if (kind === 'settings') {
      const cur = getActiveSession();
      const [
        effortRes,
        compactRes,
        sandboxRes,
        memoryRes,
        telemetryRes,
        voiceRes,
        automationRes,
        channelsRes,
        cloudflareRes,
        authProviderRes,
        showThinkingRes,
        showUsageRes,
        modRes,
        autonomyRes,
        providersRes,
        mcpRes,
      ] = await Promise.all([
        client.call<{ value?: unknown }>('settings.get', { key: 'model.reasoningEffort' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'context.autoCompactThreshold' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'safety.sandbox' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'memory.enabled' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'telemetry.enabled' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'voice.enabled' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'automation.enabled' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'channels.enabled' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'remote.cloudflareHostname' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'auth.defaultProvider' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'display.showThinking' }).catch(() => null),
        client.call<{ value?: unknown }>('settings.get', { key: 'display.showUsage' }).catch(() => null),
        client.call<{ modules?: Array<{ enabled: boolean; builtIn?: boolean }> }>('modules.list', {}).catch(() => null),
        client.call<{ fallbackActive?: boolean; decisionModelAvailable?: boolean }>('autonomy.get', {}).catch(() => null),
        client.call<{ providers?: Array<{ id: string; configured: boolean }> }>('providers.list', {}).catch(() => null),
        client.call<{ servers?: Array<unknown> }>('mcp.servers.list', {}).catch(() => null),
      ]);
      autonomyFallbackActive = Boolean(autonomyRes?.fallbackActive);
      const optInMods = (modRes?.modules ?? []).filter((m) => !m.builtIn);
      const enabledModCount = optInMods.filter((m) => m.enabled).length;
      const mcpServerCount = mcpRes?.servers?.length ?? 0;
      const effortVal = typeof effortRes?.value === 'string' && REASONING_EFFORTS.includes(effortRes.value as (typeof REASONING_EFFORTS)[number])
        ? effortRes.value
        : 'medium';
      const compactVal = typeof compactRes?.value === 'number' || typeof compactRes?.value === 'string'
        ? String(compactRes.value)
        : '80';
      const sandboxOn = sandboxRes?.value !== undefined && sandboxRes?.value !== null ? Boolean(sandboxRes.value) : true;
      const memoryOn = memoryRes?.value !== undefined && memoryRes?.value !== null ? Boolean(memoryRes.value) : true;
      const telemetryOn = telemetryRes?.value === true;
      const voiceOn = voiceRes?.value === true;
      const automationOn = automationRes?.value === true;
      const channelsOn = channelsRes?.value === true;
      const thinkingOn = showThinkingRes?.value !== undefined && showThinkingRes?.value !== null
        ? Boolean(showThinkingRes.value)
        : showThinking;
      const usageOn = showUsageRes?.value !== undefined && showUsageRes?.value !== null
        ? Boolean(showUsageRes.value)
        : showUsage;
      showThinking = thinkingOn;
      showUsage = usageOn;
      const cloudflareHost = typeof cloudflareRes?.value === 'string' && cloudflareRes.value.trim()
        ? cloudflareRes.value.trim()
        : 'not configured';
      const authProvider = typeof authProviderRes?.value === 'string' && authProviderRes.value.trim()
        ? authProviderRes.value.trim()
        : 'openai';
      const curAutonomy = getCurrentAutonomyLevel();
      const themeChoices = ['auto', ...getAllTuiThemes(dataDir).map((t) => t.id)];
      const entries: SettingsModalEntry[] = [
        // 1. Autonomy
        {
          id: 'cycle:autonomy',
          category: 'Autonomy',
          label: 'Autonomy Level',
          description: 'Slide left/right across the 6 autonomy stops (off / low / medium / high / max / yolo) directly in place.',
          kind: 'cycle',
          value: curAutonomy,
          choices: [...AUTONOMY_LEVELS],
        },
        {
          id: 'toggle:sandbox',
          category: 'Autonomy',
          label: 'OS Contained Sandbox',
          description: 'Contain shell and harness commands within the OS sandbox and workspace boundary.',
          kind: 'toggle',
          settingKey: 'safety.sandbox',
          value: sandboxOn ? 'on' : 'off',
        },
        // 2. Models
        {
          id: 'open:model',
          category: 'Models',
          label: 'Active Model Workspace',
          description: 'Browse and switch models grouped by provider, family, pricing, and quality tier.',
          kind: 'action',
          value: cur.model ?? 'default',
        },
        {
          id: 'cycle:driver',
          category: 'Models',
          label: 'Session Harness / Driver',
          description: 'Switch active coding harness (GoodVibes Native, Claude Code, Codex, OpenCode, Muse, ACP).',
          kind: 'cycle',
          value: cur.driverId,
          choices: DRIVER_IDS.filter((id) => id !== 'antigravity'),
        },
        {
          id: 'cycle:effort',
          category: 'Models',
          label: 'Reasoning Effort',
          description: 'Default reasoning effort for thinking-capable models.',
          kind: 'cycle',
          settingKey: 'model.reasoningEffort',
          value: effortVal,
          choices: [...REASONING_EFFORTS],
        },
        {
          id: 'cycle:authProvider',
          category: 'Models',
          label: 'Default Auth Provider',
          description: 'Preferred provider used by /login and OAuth sign-in flows.',
          kind: 'cycle',
          settingKey: 'auth.defaultProvider',
          value: authProvider,
          choices: ['openai', 'anthropic', 'google', 'openrouter', 'ollama'],
        },
        // 3. Appearance
        {
          id: 'cycle:theme',
          category: 'Appearance',
          label: 'Terminal Theme',
          description: 'Cycle themes live with instant preview right below (Auto, 14 bundled dark/light, and custom themes).',
          kind: 'cycle',
          settingKey: 'display.theme',
          value: themeId,
          choices: themeChoices,
        },
        {
          id: 'toggle:showThinking',
          category: 'Appearance',
          label: 'Show Thinking / Reasoning',
          description: 'Render live model reasoning rails in the conversation transcript as turns stream.',
          kind: 'toggle',
          settingKey: 'display.showThinking',
          value: thinkingOn ? 'on' : 'off',
        },
        {
          id: 'toggle:showUsage',
          category: 'Appearance',
          label: 'Show Turn Usage & Cost',
          description: 'Append token counts and estimated cost beneath completed assistant turns.',
          kind: 'toggle',
          settingKey: 'display.showUsage',
          value: usageOn ? 'on' : 'off',
        },
        // 4. Context
        {
          id: 'cycle:compact',
          category: 'Context',
          label: 'Auto-Compact Threshold (%)',
          description: 'Context window fill percentage at which automatic compaction triggers.',
          kind: 'cycle',
          settingKey: 'context.autoCompactThreshold',
          value: compactVal,
          choices: ['65', '75', '80', '85', '90'],
        },
        {
          id: 'toggle:memory',
          category: 'Context',
          label: 'Persistent Session Memory',
          description: 'Save and recall cross-session facts and project knowledge automatically.',
          kind: 'toggle',
          settingKey: 'memory.enabled',
          value: memoryOn ? 'on' : 'off',
        },
        {
          id: 'open:context',
          category: 'Context',
          label: 'Context Inspector',
          description: 'Inspect live context window usage, system/tool/message token breakdown, and compaction headroom.',
          kind: 'action',
          value: 'Inspect Context',
        },
        {
          id: 'open:compaction',
          category: 'Context',
          label: 'Compaction History',
          description: 'View pre-compaction snapshots, token savings, and restore points.',
          kind: 'action',
          value: 'View Snapshots',
        },
        // 5. Workspace
        {
          id: 'open:changes',
          category: 'Workspace',
          label: 'Changes & Diff Review',
          description: 'Inspect uncommitted working-tree, staged, HEAD, and session changes before committing.',
          kind: 'action',
          value: gitDirty ? 'changes pending' : 'Review Diff',
        },
        {
          id: 'open:sessions',
          category: 'Workspace',
          label: 'Sessions & Paired Workspaces',
          description: 'Switch active daemon session or start a new branch session.',
          kind: 'action',
          value: `${client.getState().sessions.length} session${client.getState().sessions.length === 1 ? '' : 's'}`,
        },
        {
          id: 'open:bookmarks',
          category: 'Workspace',
          label: 'Bookmarks & Saved Blocks',
          description: 'Search, copy, or remove bookmarked transcript replies and code blocks.',
          kind: 'action',
          value: `${bookmarks.list().length} saved`,
        },
        // 6. Extensions
        {
          id: 'open:mcp',
          category: 'Extensions',
          label: 'MCP Servers Workspace',
          description: 'Add, edit, remove, and import (.mcp.json) out-of-process MCP servers gated by PolicyGate.',
          kind: 'action',
          value: `${mcpServerCount} server${mcpServerCount === 1 ? '' : 's'}`,
        },
        {
          id: 'open:modules',
          category: 'Extensions',
          label: 'Opt-In Modules',
          description: 'Enable or disable lazy opt-in modules live (zero idle tables, timers, or RPCs while disabled).',
          kind: 'action',
          value: `${enabledModCount}/${optInMods.length} enabled`,
        },
        // 7. Automation
        {
          id: 'toggle:automation',
          category: 'Automation',
          label: 'Background Schedules & Watchers',
          description: 'Allow enabled schedule and watcher modules to run background triggers.',
          kind: 'toggle',
          settingKey: 'automation.enabled',
          value: automationOn ? 'on' : 'off',
        },
        {
          id: 'toggle:telemetry',
          category: 'Automation',
          label: 'Local Telemetry & Metrics',
          description: 'Record local token, latency, and cost metrics in the SQLite spine.',
          kind: 'toggle',
          settingKey: 'telemetry.enabled',
          value: telemetryOn ? 'on' : 'off',
        },
        {
          id: 'toggle:voice',
          category: 'Automation',
          label: 'Voice & Companion Controls',
          description: 'Enable local voice capture and paired companion device controls.',
          kind: 'toggle',
          settingKey: 'voice.enabled',
          value: voiceOn ? 'on' : 'off',
        },
        {
          id: 'toggle:channels',
          category: 'Automation',
          label: 'Chat App Bridges',
          description: 'Allow paired Telegram, Discord, Slack, and Matrix channel bridges.',
          kind: 'toggle',
          settingKey: 'channels.enabled',
          value: channelsOn ? 'on' : 'off',
        },
        // 8. System
        {
          id: 'info:cloudflare',
          category: 'System',
          label: 'Cloudflare Tunnel Hostname',
          description: 'Remote access tunnel hostname (edit in Onboarding & Setup Wizard under cloudflare).',
          kind: 'info',
          settingKey: 'remote.cloudflareHostname',
          value: cloudflareHost,
        },
        {
          id: 'open:setup',
          category: 'System',
          label: 'Onboarding & Setup Wizard',
          description: 'Configure providers, API keys, harness defaults, Cloudflare tunnel, and safety checks.',
          kind: 'action',
          value: 'Launch Setup',
        },
      ];
      activeWorkspaceModal = {
        kind: 'settings',
        entries,
        query: '',
        selectedIndex: 0,
        topicIndex: 0,
        focusRegion: 'rows',
        providers: providersRes?.providers,
        decisionModelAvailable: autonomyRes?.decisionModelAvailable,
        mcpServerCount,
        modulesEnabled: enabledModCount,
        modulesTotal: optInMods.length,
      };
      syncSpinner();
      renderNow();
      return;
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
      const [files, recentCommits] = await Promise.all([
        loadChangesModalFiles('working'),
        loadRecentCommits(),
      ]);
      activeWorkspaceModal = {
        kind: 'changes',
        scope: 'working',
        files,
        recentCommits,
        selectedIndex: 0,
        diffScrollOffset: 0,
        commentMode: false,
        commentDraft: '',
        commitMode: false,
        commitDraft: '',
        comments: [],
      };
      renderNow();
      return;
    }

    if (kind === 'mcp') {
      const mcpRes = await client.call<{
        servers: Array<{ id: string; transport?: string; toolCount?: number; status?: string; target?: string }>;
      }>('mcp.servers.list', {}).catch(() => ({ servers: [] }));
      const servers: McpWorkspaceServerEntry[] = (Array.isArray(mcpRes?.servers) ? mcpRes.servers : []).map((s) => ({
        id: s.id,
        scope: 'project',
        transport: s.transport === 'http' ? 'http' : s.transport === 'sse' || s.transport === 'http-sse' ? 'sse' : 'stdio',
        status: s.status === 'error' ? 'error' : s.status === 'disconnected' ? 'disconnected' : 'connected',
        toolCount: s.toolCount ?? 0,
        target: s.target ?? '',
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
      const curModel = getActiveSession().model;
      const [catRes, provListRes] = await Promise.all([
        client.call<RpcModelCatalogResponse>('models.catalog', {}).catch(() => null),
        client.call<{ providers?: Array<{ id: string; displayName?: string }> }>('providers.list', {}).catch(() => null),
      ]);
      const providerNames: Record<string, string> = {};
      for (const p of provListRes?.providers ?? []) {
        if (p.displayName) providerNames[p.id] = p.displayName;
      }
      const models: ModelCatalogEntry[] = catRes && Array.isArray(catRes.models) && catRes.models.length > 0
        ? catRes.models.map((m) => mapRpcModelToEntry(m, curModel))
        : await buildFallbackModelsFromProviders();
      const ticket = ++modelCatalogLoadSeq;
      const initQ = opts?.initialQuery?.trim() ?? '';
      const matchedExactProvider = initQ && models.some((m) => m.provider.toLowerCase() === initQ.toLowerCase())
        ? models.find((m) => m.provider.toLowerCase() === initQ.toLowerCase())!.provider
        : null;
      const nextModelModal: Extract<ActiveWorkspaceModal, { kind: 'model' }> = {
        kind: 'model',
        models,
        providerNames,
        selectedProvider: matchedExactProvider,
        query: matchedExactProvider ? '' : initQ,
        categoryFilter: 'all',
        availableOnly: false,
        groupBy: 'provider',
        selectedIndex: 0,
        refreshing: false,
        fetchedAt: catRes?.fetchedAt ?? null,
        loadTicket: ticket,
      };
      activeWorkspaceModal = nextModelModal;
      renderNow();
      // Auto-refresh live models asynchronously if the catalog is stale, empty, or the daemon predates `models.catalog`
      const needsRefresh =
        !catRes
        || !Array.isArray(catRes.models)
        || Boolean(catRes.stale)
        || (catRes.sources?.modelsDev === 0 && catRes.sources?.liveProviders === 0);
      if (needsRefresh) {
        triggerModelWorkspaceRefresh(nextModelModal, false);
      }
      return;
    }

    if (kind === 'providers') {
      const providers = await loadProvidersForModal();
      const initialQuery = opts?.initialQuery ?? '';
      const initialFilter: ProviderFilterTab =
        opts?.initialTab === 'subscriptions' || opts?.initialTab === 'configured' || opts?.initialTab === 'unconfigured'
          ? opts.initialTab
          : 'all';
      const nextProvModal: Extract<ActiveWorkspaceModal, { kind: 'providers' }> = {
        kind: 'providers',
        providers,
        query: initialQuery,
        filter: initialFilter,
        selectedIndex: 0,
        mode: 'browse',
        keyDraft: '',
        codeDraft: '',
        refreshing: false,
        loadTicket: ++modelCatalogLoadSeq,
      };
      activeWorkspaceModal = nextProvModal;
      if (opts?.autoConfigure && initialQuery) {
        const matched = filterProviderModalEntries(providers, initialQuery, initialFilter)[0]
          ?? filterProviderModalEntries(providers, initialQuery, 'all')[0];
        if (matched) {
          if (matched.subscriptionProvider) {
            startSubscriptionAuthFlow(nextProvModal, matched.subscriptionProvider);
            return;
          }
          if (!matched.localOnly) {
            nextProvModal.mode = 'set-key';
          }
        }
      }
      renderNow();
      return;
    }

    if (kind === 'drivers') {
      const res = await client.call<{
        drivers: Array<{ id: string; displayName: string; installed: boolean; authenticated?: boolean; e2eTestingPaused?: boolean; models?: readonly string[] }>;
      }>('drivers.status', {}).catch(() => ({ drivers: [] }));
      const curDriver = getActiveSession().driverId;
      const entries: DriverModalEntry[] = res.drivers.map((d) => ({
        ...d,
        active: d.id === curDriver,
      }));
      const activeIdx = Math.max(0, entries.findIndex((d) => d.active));
      activeWorkspaceModal = {
        kind: 'drivers',
        drivers: entries,
        selectedIndex: activeIdx,
      };
      renderNow();
      return;
    }

    if (kind === 'permissions') {
      const [rulesRes, nrRes, expRes] = await Promise.all([
        client.call<{ rules: PermissionRuleEntry[] }>('permissions.rules.list', {}).catch(() => ({ rules: [] })),
        client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.list', {}).catch(() => ({ patterns: [] })),
        client.call<{ exposures: ExposureEntry[] }>('exposure.list', { sessionId: activeSessionId }).catch(() => ({ exposures: [] })),
      ]);
      const initTab: PermissionsTab =
        opts?.initialTab === 'never-run' || opts?.initialTab === 'exposure' ? opts.initialTab : 'rules';
      activeWorkspaceModal = {
        kind: 'permissions',
        tab: initTab,
        rules: rulesRes.rules ?? [],
        neverRun: nrRes.patterns ?? [],
        exposures: expRes.exposures ?? [],
        selectedIndex: 0,
        addingNeverRun: false,
        neverRunDraft: '',
      };
      renderNow();
      return;
    }

    if (kind === 'effort') {
      const effPicked = await openModalPicker({
        title: 'Reasoning Effort',
        items: REASONING_EFFORTS.map((e) => ({ id: e, label: e, category: 'Effort' })),
      });
      if (effPicked) {
        await client.call('settings.set', { key: 'model.reasoningEffort', value: effPicked.id });
        setTransientStatus(`Reasoning effort set to "${effPicked.id}"`);
      }
      return;
    }

    if (kind !== 'setup') {
      const data = await loadResourceInspector(kind);
      activeWorkspaceModal = {
        kind: 'inspector',
        resourceKind: kind,
        title: data.title,
        subtitle: data.subtitle,
        emptyMessage: data.emptyMessage,
        primaryHint: data.primaryHint,
        deleteHint: data.deleteHint,
        items: data.items,
        query: opts?.initialQuery ?? '',
        selectedIndex: 0,
      };
      renderNow();
      return;
    }

    // `setup` (Onboarding Wizard across all 11 ONBOARDING_TOPICS backed by real daemon settings)
    const cur = getActiveSession();
    const readBoolSetting = async (key: string, fallback: boolean): Promise<boolean> => {
      const res = await client.call<{ value: unknown }>('settings.get', { key }).catch(() => ({ value: undefined }));
      return res.value !== undefined && res.value !== null ? Boolean(res.value) : fallback;
    };
    const readStringSetting = async (key: string, fallback: string): Promise<string> => {
      const res = await client.call<{ value: unknown }>('settings.get', { key }).catch(() => ({ value: undefined }));
      return res.value !== undefined && res.value !== null ? String(res.value) : fallback;
    };
    const [
      sandboxEnabled,
      reasoningEffort,
      memoryEnabled,
      telemetryEnabled,
      cloudflareDomain,
      automationEnabled,
      voiceEnabled,
      chatAppsEnabled,
      signInProvider,
      advancedCompactPct,
    ] = await Promise.all([
      readBoolSetting('safety.sandbox', true),
      readStringSetting('model.reasoningEffort', 'medium'),
      readBoolSetting('memory.enabled', true),
      readBoolSetting('telemetry.enabled', false),
      readStringSetting('remote.cloudflareHostname', ''),
      readBoolSetting('automation.enabled', false),
      readBoolSetting('voice.enabled', false),
      readBoolSetting('channels.enabled', false),
      readStringSetting('auth.defaultProvider', 'openai'),
      readStringSetting('context.autoCompactThreshold', '80'),
    ]);

    const fieldsByTopic: Record<OnboardingTopic, OnboardingField[]> = {
      model: [
        { id: 'driver', label: 'Session Harness', kind: 'text', description: 'Active coding harness driver (Space/Enter to cycle)', value: cur.driverId },
        { id: 'model', label: 'Default Model', kind: 'modelPicker', description: 'Primary model for turns (type or Space/Enter to cycle)', value: cur.model ?? 'auto' },
        { id: 'theme', label: 'Terminal Theme', kind: 'text', description: 'TUI color theme or auto/system (Space/Enter to cycle)', value: themeId },
      ],
      'sign-in': [
        { id: 'auth.defaultProvider', label: 'Default Auth Provider', kind: 'text', description: 'Preferred provider for /login & OAuth sign-in', value: signInProvider },
      ],
      'chat-apps': [
        { id: 'channels.enabled', label: 'Enable Chat App Bridges', kind: 'checklist', description: 'Allow Telegram/Discord/Slack/Matrix channel bridges', value: chatAppsEnabled },
      ],
      cloudflare: [
        { id: 'remote.cloudflareHostname', label: 'Cloudflare Tunnel Host', kind: 'text', description: 'Optional Cloudflare Tunnel hostname for remote access', value: cloudflareDomain },
      ],
      safety: [
        { id: 'autonomy', label: 'Autonomy Level', kind: 'text', description: 'Autonomy slider setting (off..yolo, Space/Enter to cycle)', value: getCurrentAutonomyLevel() },
        { id: 'safety.sandbox', label: 'OS Contained Sandbox', kind: 'checklist', description: 'Run shell & harness tools inside OS sandbox', value: sandboxEnabled },
      ],
      memory: [
        { id: 'memory.enabled', label: 'Persistent Session Memory', kind: 'checklist', description: 'Save and recall cross-session facts automatically', value: memoryEnabled },
      ],
      telemetry: [
        { id: 'telemetry.enabled', label: 'Local Observability Telemetry', kind: 'checklist', description: 'Record local token/cost/latency metrics', value: telemetryEnabled },
      ],
      automation: [
        { id: 'automation.enabled', label: 'Background Schedules & Watchers', kind: 'checklist', description: 'Enable scheduled jobs, watchers, and triggers', value: automationEnabled },
      ],
      'devices-voice': [
        { id: 'voice.enabled', label: 'Voice & Companion Devices', kind: 'checklist', description: 'Enable voice input/output and paired device links', value: voiceEnabled },
      ],
      'provider-behaviour': [
        { id: 'model.reasoningEffort', label: 'Reasoning Effort', kind: 'text', description: 'Default reasoning effort (low/medium/high)', value: reasoningEffort },
      ],
      advanced: [
        { id: 'context.autoCompactThreshold', label: 'Auto-Compact Threshold (%)', kind: 'text', description: 'Context usage percentage before automatic compaction', value: advancedCompactPct },
      ],
    };
    activeWorkspaceModal = {
      kind: 'setup',
      topicIndex: 0,
      selectedIndex: 0,
      fieldsByTopic,
    };
    renderNow();
  };

  const loadRecentCommits = async (): Promise<string[]> => {
    try {
      const res = await runContained(['git', 'log', '-n', '5', '--oneline'], {
        cwd,
        workspaceRoot: cwd,
        timeoutMs: 3_000,
        maxOutputBytes: 16 * 1024,
        useBubblewrap: false,
      });
      if (res.exitCode === 0 && res.stdout.trim()) {
        return res.stdout.trim().split('\n').slice(0, 5);
      }
    } catch { /* non-git directory or git unavailable */ }
    return [];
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
    // Parse unified diff into per-file sections so hunks, first-hunk patch, and semantic diffs are accurate per file
    const byPath = new Map<string, {
      added: number;
      removed: number;
      hunks: string[];
      before: string[];
      after: string[];
      oldHeader?: string;
      newHeader?: string;
      firstHunkLines: string[];
      inFirstHunk: boolean;
      sawFirstHunk: boolean;
    }>();
    let curPath: string | null = null;
    for (const line of diffText.split('\n')) {
      const hdr = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (hdr) {
        curPath = hdr[2]!;
        if (!byPath.has(curPath)) {
          byPath.set(curPath, {
            added: 0,
            removed: 0,
            hunks: [],
            before: [],
            after: [],
            firstHunkLines: [],
            inFirstHunk: false,
            sawFirstHunk: false,
          });
        }
        continue;
      }
      if (!curPath) continue;
      const entry = byPath.get(curPath)!;
      if (line.startsWith('--- ')) {
        entry.oldHeader = line;
        continue;
      }
      if (line.startsWith('+++ ')) {
        entry.newHeader = line;
        continue;
      }
      if (line.startsWith('@@')) {
        entry.hunks.push(line);
        if (!entry.sawFirstHunk) {
          entry.sawFirstHunk = true;
          entry.inFirstHunk = true;
          entry.firstHunkLines.push(line);
        } else {
          entry.inFirstHunk = false;
        }
      } else if (line.startsWith('+') && !line.startsWith('+++')) {
        entry.added += 1;
        entry.hunks.push(line);
        entry.after.push(line.slice(1));
        if (entry.inFirstHunk) entry.firstHunkLines.push(line);
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        entry.removed += 1;
        entry.hunks.push(line);
        entry.before.push(line.slice(1));
        if (entry.inFirstHunk) entry.firstHunkLines.push(line);
      } else if (line.startsWith(' ')) {
        entry.before.push(line.slice(1));
        entry.after.push(line.slice(1));
        if (entry.inFirstHunk) entry.firstHunkLines.push(line);
      } else if (line === '\\ No newline at end of file') {
        if (entry.inFirstHunk) entry.firstHunkLines.push(line);
      } else if (entry.inFirstHunk) {
        entry.inFirstHunk = false;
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
        byPath.set(f.path, {
          added: 0,
          removed: 0,
          hunks: [],
          before: [],
          after: [],
          firstHunkLines: [],
          inFirstHunk: false,
          sawFirstHunk: false,
        });
      }
    }

    const files: ChangedFileEntry[] = [];
    for (const [path, info] of byPath.entries()) {
      // `session` scope restricts to paths modified by tools in the active session
      if (scope === 'session') {
        const normalized = path.replace(/^\.\//, '');
        if (!sessionTouchedPaths.has(normalized) && !sessionTouchedPaths.has(path)) {
          continue;
        }
      }
      const staged = stagedByPath.get(path) ?? (scope === 'staged');
      const sem = info.before.length > 0 || info.after.length > 0
        ? computeSemanticDiff(info.before.join('\n'), info.after.join('\n'))
        : undefined;
      const firstHunkPatch = info.oldHeader && info.newHeader && info.firstHunkLines.length >= 2
        ? `${[info.oldHeader, info.newHeader, ...info.firstHunkLines].join('\n')}\n`
        : undefined;
      files.push({
        path,
        added: info.added,
        removed: info.removed,
        staged,
        ...(sem && sem.totalChanges > 0 ? { semanticDiff: sem } : {}),
        ...(info.hunks.length > 0 ? { hunks: info.hunks.slice(0, 30) } : {}),
        ...(firstHunkPatch ? { firstHunkPatch } : {}),
      });
    }
    return files;
  };

  const getSettingsTopics = (entries: readonly SettingsModalEntry[]): string[] => {
    const presentCats = new Set(entries.map((e) => e.category));
    const ordered: string[] = SETTINGS_TOPICS.filter((t) => presentCats.has(t));
    for (const cat of presentCats) {
      if (!ordered.includes(cat as SettingsTopic)) ordered.push(cat);
    }
    return ordered;
  };

  const activateSettingsEntry = (
    wm: Extract<ActiveWorkspaceModal, { kind: 'settings' }>,
    entry: SettingsModalEntry,
    delta: -1 | 1 = 1,
  ): void => {
    if (entry.kind === 'action') {
      const target = entry.id.slice('open:'.length) as WorkspaceModalKind;
      void openWorkspaceModal(target);
      return;
    }
    if (entry.kind === 'info') {
      wm.statusNotice = 'Edit this setting inside the Onboarding & Setup Wizard (System → Onboarding & Setup Wizard)';
      renderNow();
      return;
    }
    const rawIdx = wm.entries.findIndex((e) => e.id === entry.id);
    if (entry.kind === 'toggle' && entry.settingKey) {
      const nextBool = entry.value !== 'on';
      const nextVal = nextBool ? 'on' : 'off';
      if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextVal };
      if (entry.id === 'toggle:showThinking') showThinking = nextBool;
      if (entry.id === 'toggle:showUsage') showUsage = nextBool;
      wm.statusNotice = `${entry.label}: ${nextVal}`;
      void client.call('settings.set', { key: entry.settingKey, value: nextBool })
        .then(() => {
          setTransientStatus(`${entry.label}: ${nextVal}`);
        })
        .catch((err) => {
          const msg = `Setting error: ${err instanceof Error ? err.message : String(err)}`;
          if (activeWorkspaceModal === wm) wm.statusNotice = msg;
          setTransientStatus(msg);
        });
      renderNow();
      return;
    }
    if (entry.kind === 'cycle' && entry.choices && entry.choices.length > 0) {
      const curIdx = Math.max(0, entry.choices.indexOf(entry.value));
      const nextChoice = entry.choices[(curIdx + delta + entry.choices.length) % entry.choices.length]!;
      if (entry.id === 'cycle:autonomy') {
        const nextLvl = nextChoice as AutonomyLevel;
        if (nextLvl === 'yolo' && !wm.pendingYoloConfirm) {
          wm.pendingYoloConfirm = true;
          wm.statusNotice = 'Press Enter/→ again to confirm YOLO! (hard floor still enforced)';
          renderNow();
          return;
        }
        wm.pendingYoloConfirm = false;
        if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextLvl };
        wm.statusNotice = `${entry.label}: ${nextLvl === 'yolo' ? 'YOLO!' : nextLvl}`;
        syncSpinner();
        void applyAutonomyLevel(nextLvl)
          .then(() => {
            void client.call<{ fallbackActive?: boolean; decisionModelAvailable?: boolean }>('autonomy.get', {})
              .then((res) => {
                if (activeWorkspaceModal === wm && res) {
                  wm.decisionModelAvailable = res.decisionModelAvailable;
                  autonomyFallbackActive = Boolean(res.fallbackActive);
                  renderNow();
                }
              })
              .catch(() => {});
          })
          .catch((err) => {
            const msg = `Autonomy error: ${err instanceof Error ? err.message : String(err)}`;
            if (activeWorkspaceModal === wm) wm.statusNotice = msg;
            setTransientStatus(msg);
          });
        renderNow();
        return;
      }
      wm.pendingYoloConfirm = false;
      if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextChoice };
      wm.statusNotice = `${entry.label}: ${nextChoice}`;
      if (entry.id === 'cycle:theme') {
        ioHooks.setThemeId(nextChoice);
        void client.call('settings.set', { key: 'display.theme', value: nextChoice })
          .then(() => setTransientStatus(`Theme set to "${nextChoice}"`))
          .catch((err) => {
            const msg = `Theme error: ${err instanceof Error ? err.message : String(err)}`;
            if (activeWorkspaceModal === wm) wm.statusNotice = msg;
            setTransientStatus(msg);
          });
      } else if (entry.id === 'cycle:driver') {
        void client.call('session.update', { sessionId: activeSessionId, driverId: nextChoice as DriverId })
          .then(() => {
            void client.call('settings.set', { key: 'drivers.default', value: nextChoice }).catch(() => {});
            setTransientStatus(`Driver set to "${nextChoice}"`);
          })
          .catch((err) => {
            const msg = `Driver error: ${err instanceof Error ? err.message : String(err)}`;
            if (activeWorkspaceModal === wm) wm.statusNotice = msg;
            setTransientStatus(msg);
          });
      } else if (entry.settingKey) {
        const parsedVal = entry.settingKey === 'context.autoCompactThreshold' ? Number(nextChoice) : nextChoice;
        void client.call('settings.set', { key: entry.settingKey, value: parsedVal })
          .then(() => {
            setTransientStatus(`${entry.label}: ${nextChoice}`);
            if (entry.settingKey === 'decision.policy') {
              void client.call<{ fallbackActive?: boolean; decisionModelAvailable?: boolean }>('autonomy.get', {})
                .then((res) => {
                  if (activeWorkspaceModal === wm && res) {
                    wm.decisionModelAvailable = res.decisionModelAvailable;
                    autonomyFallbackActive = Boolean(res.fallbackActive);
                    renderNow();
                  }
                })
                .catch(() => {});
            }
          })
          .catch((err) => {
            const msg = `Setting error: ${err instanceof Error ? err.message : String(err)}`;
            if (activeWorkspaceModal === wm) wm.statusNotice = msg;
            setTransientStatus(msg);
          });
      }
      renderNow();
    }
  };

  const toggleModuleEntry = (
    wm: Extract<ActiveWorkspaceModal, { kind: 'modules' }>,
    picked: ModuleModalEntry,
  ): void => {
    const nextEnabled = !picked.enabled;
    const rawIdx = wm.modules.findIndex((m) => m.id === picked.id);
    if (rawIdx >= 0) wm.modules[rawIdx] = { ...picked, enabled: nextEnabled };
    wm.statusNotice = `${nextEnabled ? 'Enabled' : 'Disabled'} ${picked.id}`;
    renderNow();
    void client.call('modules.setEnabled', { moduleId: picked.id, enabled: nextEnabled })
      .then(() => setTransientStatus(`${nextEnabled ? 'Enabled' : 'Disabled'} module "${picked.id}"`))
      .catch((err) => {
        if (rawIdx >= 0) wm.modules[rawIdx] = picked;
        const msg = `Module error: ${err instanceof Error ? err.message : String(err)}`;
        if (activeWorkspaceModal === wm) wm.statusNotice = msg;
        setTransientStatus(msg);
        renderNow();
      });
  };

  const switchChangesScope = (
    wm: Extract<ActiveWorkspaceModal, { kind: 'changes' }>,
    nextScope: ChangesViewScope,
  ): void => {
    wm.scope = nextScope;
    wm.selectedIndex = 0;
    wm.diffScrollOffset = 0;
    wm.statusNotice = undefined;
    renderNow();
    void loadChangesModalFiles(nextScope).then((refreshed) => {
      if (activeWorkspaceModal?.kind === 'changes' && activeWorkspaceModal.scope === nextScope) {
        activeWorkspaceModal.files = refreshed;
        renderNow();
      }
    });
  };

  const handleWorkspaceModalKey = (ev: Extract<TerminalEvent, { kind: 'key' }>, nav: ReturnType<KeybindingsManager['translateNavigation']>): void => {
    const wm = activeWorkspaceModal;
    if (!wm) return;

    if (nav === 'back' || (ev.ctrl && ev.name === 'c')) {
      if (wm.kind === 'settings' && wm.query.length > 0 && !(ev.ctrl && ev.name === 'c')) {
        wm.query = '';
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (wm.kind === 'changes' && wm.commentMode) {
        wm.commentMode = false;
        wm.commentDraft = '';
        renderNow();
        return;
      }
      if (wm.kind === 'changes' && wm.commitMode) {
        wm.commitMode = false;
        wm.commitDraft = '';
        renderNow();
        return;
      }
      if (wm.kind === 'mcp' && wm.mode === 'form') {
        wm.mode = 'browse';
        wm.editingId = undefined;
        renderNow();
        return;
      }
      if (wm.kind === 'mcp' && wm.confirmRemoveId) {
        wm.confirmRemoveId = undefined;
        renderNow();
        return;
      }
      if (wm.kind === 'autonomy' && wm.confirmingYolo) {
        wm.confirmingYolo = false;
        renderNow();
        return;
      }
      if (wm.kind === 'model' && wm.selectedProvider && !(ev.ctrl && ev.name === 'c')) {
        wm.selectedProvider = null;
        wm.query = '';
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        renderNow();
        return;
      }
      if (wm.kind === 'providers' && (wm.mode === 'set-key' || wm.mode === 'oauth-pending') && !(ev.ctrl && ev.name === 'c')) {
        stopSubscriptionPoll();
        if (wm.mode === 'oauth-pending' && wm.oauthInfo?.flowId) {
          void client.call('auth.subscription.cancel', { flowId: wm.oauthInfo.flowId }).catch(() => {});
        }
        wm.mode = 'browse';
        wm.keyDraft = '';
        wm.codeDraft = '';
        wm.oauthInfo = undefined;
        renderNow();
        return;
      }
      if (wm.kind === 'permissions' && wm.addingNeverRun && !(ev.ctrl && ev.name === 'c')) {
        wm.addingNeverRun = false;
        wm.neverRunDraft = '';
        renderNow();
        return;
      }
      if (wm.kind === 'theme') {
        ioHooks.setThemeId(wm.originalThemeId);
      }
      closeModal(null);
      return;
    }

    if (wm.kind === 'settings') {
      const searching = wm.query.trim().length > 0;
      const presentTopics = getSettingsTopics(wm.entries);
      const activeTopic = presentTopics[Math.max(0, Math.min(presentTopics.length - 1, wm.topicIndex))];
      const filtered = filterSettingsEntries(wm.entries, wm.query, searching ? undefined : activeTopic);

      if (ev.name === 'tab' && !searching) {
        wm.focusRegion = wm.focusRegion === 'topics' ? 'rows' : 'topics';
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        renderNow();
        return;
      }
      if (ev.ctrl && ev.name === 'u') {
        wm.query = '';
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        renderNow();
        return;
      }
      if (ev.name === 'backspace') {
        wm.query = wm.query.slice(0, -1);
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        renderNow();
        return;
      }

      // Strictly isolate left topic-rail navigation so Left/Space/etc. NEVER leak into right-pane settings!
      if (!searching && wm.focusRegion === 'topics') {
        if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
          const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
          wm.topicIndex = Math.max(0, wm.topicIndex - step);
          wm.selectedIndex = 0;
          wm.statusNotice = undefined;
          wm.pendingYoloConfirm = false;
          renderNow();
        } else if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
          const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
          wm.topicIndex = Math.min(Math.max(0, presentTopics.length - 1), wm.topicIndex + step);
          wm.selectedIndex = 0;
          wm.statusNotice = undefined;
          wm.pendingYoloConfirm = false;
          renderNow();
        } else if (nav === 'move-right' || nav === 'choose' || ev.name === 'space' || ev.char === ' ') {
          wm.focusRegion = 'rows';
          renderNow();
        } else if (nav === 'move-left') {
          // Already on left topic rail — do nothing!
        } else if (ev.char && !ev.ctrl && !ev.alt) {
          wm.query += ev.char;
          wm.selectedIndex = 0;
          wm.statusNotice = undefined;
          wm.pendingYoloConfirm = false;
          renderNow();
        }
        return;
      }

      // Right pane (`rows`) or active search results
      if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        renderNow();
        return;
      }
      if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        renderNow();
        return;
      }
      if (nav === 'move-left') {
        const entry = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
        if (entry?.kind === 'cycle') {
          activateSettingsEntry(wm, entry, -1);
        } else if (!searching) {
          wm.focusRegion = 'topics';
          wm.statusNotice = undefined;
          wm.pendingYoloConfirm = false;
          renderNow();
        }
        return;
      }
      if (nav === 'move-right') {
        const entry = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
        if (entry?.kind === 'cycle') {
          activateSettingsEntry(wm, entry, 1);
        }
        return;
      }
      if (nav === 'choose' || ((ev.name === 'space' || ev.char === ' ') && wm.query.length === 0)) {
        const entry = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
        if (!entry) return;
        activateSettingsEntry(wm, entry, 1);
        return;
      }
      if (ev.char && !ev.ctrl && !ev.alt) {
        wm.query += ev.char;
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        renderNow();
      }
      return;
    }

    if (wm.kind === 'autonomy') {
      if (nav === 'move-up' || nav === 'move-left' || ev.name === 'home') {
        wm.selectedIndex = ev.name === 'home' ? 0 : Math.max(0, wm.selectedIndex - 1);
        wm.confirmingYolo = false;
        syncSpinner();
        renderNow();
        return;
      }
      if (nav === 'move-down' || nav === 'move-right' || ev.name === 'end') {
        wm.selectedIndex = ev.name === 'end' ? AUTONOMY_LEVELS.length - 1 : Math.min(AUTONOMY_LEVELS.length - 1, wm.selectedIndex + 1);
        wm.confirmingYolo = false;
        syncSpinner();
        renderNow();
        return;
      }
      if (nav === 'choose' || ev.name === 'space' || ev.char === ' ') {
        const nextLvl = AUTONOMY_LEVELS[Math.max(0, Math.min(AUTONOMY_LEVELS.length - 1, wm.selectedIndex))]!;
        if (nextLvl === 'yolo' && !wm.confirmingYolo) {
          wm.confirmingYolo = true;
          syncSpinner();
          renderNow();
          return;
        }
        closeModal(null);
        void applyAutonomyLevel(nextLvl).catch((err) => setTransientStatus(err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    if (wm.kind === 'theme') {
      if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        const previewTheme = wm.themes[wm.selectedIndex];
        if (previewTheme) ioHooks.setThemeId(previewTheme.id);
        renderNow();
        return;
      }
      if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, wm.themes.length - 1), wm.selectedIndex + step);
        const previewTheme = wm.themes[wm.selectedIndex];
        if (previewTheme) ioHooks.setThemeId(previewTheme.id);
        renderNow();
        return;
      }
      if (nav === 'choose') {
        const chosen = wm.themes[wm.selectedIndex];
        closeModal(null);
        if (chosen) {
          ioHooks.setThemeId(chosen.id);
          void client.call('settings.set', { key: 'display.theme', value: chosen.id }).catch(() => {});
          setTransientStatus(`Theme set to "${chosen.name}"`);
        }
      }
      return;
    }

    if (wm.kind === 'sessions') {
      const filtered = filterSessionModalEntries(wm.sessions, wm.query);
      if (ev.ctrl && ev.name === 'u') {
        wm.query = '';
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        renderNow();
        return;
      }
      if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
        renderNow();
        return;
      }
      if (ev.ctrl && ev.name === 'n') {
        closeModal(null);
        lineChain = lineChain.then(() => deps.executeLine('/new', ioHooks));
        return;
      }
      if (ev.name === 'backspace') {
        wm.query = wm.query.slice(0, -1);
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (nav === 'choose') {
        const picked = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
        closeModal(null);
        if (picked) {
          void client.loadSessionDetail(picked.id).then(() => {
            activeModeOverride = undefined;
            ioHooks.setSessionId(picked.id);
            setTransientStatus(`Switched to "${picked.title}"`);
          }).catch((err) => setTransientStatus(`Switch session error: ${err instanceof Error ? err.message : String(err)}`));
        }
        return;
      }
      if (ev.char && !ev.ctrl && !ev.alt) {
        wm.query += ev.char;
        wm.selectedIndex = 0;
        renderNow();
      }
      return;
    }

    if (wm.kind === 'modules') {
      const filtered = filterModuleModalEntries(wm.modules, wm.query);
      if (ev.ctrl && ev.name === 'u') {
        wm.query = '';
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        wm.statusNotice = undefined;
        renderNow();
        return;
      }
      if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
        wm.statusNotice = undefined;
        renderNow();
        return;
      }
      if (ev.name === 'backspace') {
        wm.query = wm.query.slice(0, -1);
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (nav === 'choose' || ((ev.name === 'space' || ev.char === ' ') && wm.query.length === 0)) {
        const picked = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
        if (!picked) return;
        toggleModuleEntry(wm, picked);
        return;
      }
      if (ev.char && !ev.ctrl && !ev.alt) {
        wm.query += ev.char;
        wm.selectedIndex = 0;
        renderNow();
      }
      return;
    }

    if (wm.kind === 'context') {
      const ctxData = getContextInspectorData();
      const maxScrollBack = computeContextInspectorMaxScrollBack(
        ctxData.messages.length,
        computeModalBodyHeight(getSize().rows),
        ctxData.warnCompact,
      );
      if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? maxScrollBack : ev.name === 'pageup' ? 5 : 1;
        wm.scrollBack = Math.min(maxScrollBack, wm.scrollBack + step);
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? maxScrollBack : ev.name === 'pagedown' ? 5 : 1;
        wm.scrollBack = Math.max(0, Math.min(maxScrollBack, wm.scrollBack) - step);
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
      if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, wm.entries.length - 1), wm.selectedIndex + step);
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
            composer.setValue(stripAllAnsi(steerMsg));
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
      if (wm.commitMode) {
        if (ev.name === 'return') {
          const msg = wm.commitDraft.trim();
          wm.commitMode = false;
          wm.commitDraft = '';
          if (msg) {
            void client.call('git.commit', { cwd, message: msg })
              .then(async () => {
                const [refreshed, commits] = await Promise.all([
                  loadChangesModalFiles(wm.scope),
                  loadRecentCommits(),
                ]);
                if (activeWorkspaceModal?.kind === 'changes') {
                  activeWorkspaceModal.files = refreshed;
                  activeWorkspaceModal.recentCommits = commits;
                  activeWorkspaceModal.selectedIndex = Math.min(activeWorkspaceModal.selectedIndex, Math.max(0, refreshed.length - 1));
                  activeWorkspaceModal.statusNotice = `Committed: ${msg.slice(0, 60)}`;
                }
                refreshGitDirty();
                setTransientStatus(`Committed: ${msg.slice(0, 60)}`);
              })
              .catch((err) => {
                const m = `Git commit error: ${err instanceof Error ? err.message : String(err)}`;
                if (activeWorkspaceModal === wm) wm.statusNotice = m;
                setTransientStatus(m);
              });
          }
          renderNow();
        } else if (ev.name === 'backspace') {
          wm.commitDraft = wm.commitDraft.slice(0, -1);
          renderNow();
        } else if (ev.char && !ev.ctrl && !ev.alt) {
          wm.commitDraft += ev.char;
          renderNow();
        }
        return;
      }
      if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        wm.diffScrollOffset = 0;
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, wm.files.length - 1), wm.selectedIndex + step);
        wm.diffScrollOffset = 0;
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'move-left' || ev.name === 'left') {
        wm.diffScrollOffset = Math.max(0, wm.diffScrollOffset - 4);
        renderNow();
      } else if (nav === 'move-right' || ev.name === 'right') {
        const maxHunks = Math.max(0, (wm.files[wm.selectedIndex]?.hunks?.length ?? 0) - 8);
        wm.diffScrollOffset = Math.min(maxHunks, wm.diffScrollOffset + 4);
        renderNow();
      } else if (ev.name === 'tab' || ev.char === 'v') {
        const scopes: readonly ChangesViewScope[] = ['working', 'staged', 'head', 'session'];
        const delta = ev.name === 'tab' && ev.shift ? scopes.length - 1 : 1;
        const nextScope = scopes[(scopes.indexOf(wm.scope) + delta) % scopes.length]!;
        switchChangesScope(wm, nextScope);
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
                const msg = `${cur.staged ? 'Unstaged' : 'Staged'} ${cur.path}`;
                activeWorkspaceModal.statusNotice = msg;
                setTransientStatus(msg);
              }
            })
            .catch((err) => {
              const m = `Git stage error: ${err instanceof Error ? err.message : String(err)}`;
              if (activeWorkspaceModal === wm) wm.statusNotice = m;
              setTransientStatus(m);
            });
        }
      } else if (ev.char === 'r') {
        const cur = wm.files[wm.selectedIndex];
        if (cur) {
          const revertingHunk = Boolean(cur.firstHunkPatch && wm.scope !== 'staged');
          const revertPromise = revertingHunk
            ? client.call('git.revertHunk', { cwd, patch: cur.firstHunkPatch })
            : client.call('git.revertFile', { cwd, filePath: cur.path });
          void revertPromise
            .then(async () => {
              const refreshed = await loadChangesModalFiles(wm.scope);
              if (activeWorkspaceModal?.kind === 'changes') {
                activeWorkspaceModal.files = refreshed;
                activeWorkspaceModal.selectedIndex = Math.min(activeWorkspaceModal.selectedIndex, Math.max(0, refreshed.length - 1));
                activeWorkspaceModal.statusNotice = `Reverted ${revertingHunk ? 'hunk in ' : ''}${cur.path}`;
              }
              refreshGitDirty();
              setTransientStatus(`Reverted ${revertingHunk ? 'hunk in ' : ''}${cur.path}`);
            })
            .catch((err) => {
              const m = `Git revert error: ${err instanceof Error ? err.message : String(err)}`;
              if (activeWorkspaceModal === wm) wm.statusNotice = m;
              setTransientStatus(m);
            });
        }
      } else if (ev.char === 'e') {
        const cur = wm.files[wm.selectedIndex];
        if (cur) {
          try {
            const fullPath = assertWithinWorkspace(cwd, cur.path);
            const rawEditor = (process.env['VISUAL'] || process.env['EDITOR'] || 'vi').trim();
            const argv = parseEditorCommand(rawEditor);
            if (argv.length > 0 && argv[0]) {
              process.off('SIGINT', onSigint);
              if (!deps.subscribeStdin) process.stdin.off('data', onStdinData);
              try {
                if (process.stdin.isTTY) {
                  try { process.stdin.setRawMode(false); } catch { /* ignore */ }
                }
                compositor.leave();
                runInteractiveTtyCommand([...argv, fullPath], { cwd, env: process.env });
              } finally {
                compositor.enter();
                if (process.stdin.isTTY) {
                  try { process.stdin.setRawMode(true); } catch { /* ignore */ }
                }
                if (!deps.subscribeStdin) process.stdin.on('data', onStdinData);
                process.on('SIGINT', onSigint);
                compositor.invalidate();
              }
              void loadChangesModalFiles(wm.scope).then((refreshed) => {
                if (activeWorkspaceModal?.kind === 'changes') {
                  activeWorkspaceModal.files = refreshed;
                  activeWorkspaceModal.selectedIndex = Math.max(
                    0,
                    Math.min(activeWorkspaceModal.selectedIndex, refreshed.length - 1),
                  );
                  renderNow();
                }
              });
              setTransientStatus(`Edited ${cur.path} in ${argv[0]}`);
            }
          } catch (err) {
            setTransientStatus(`Cannot open file: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } else if (ev.char === 'm') {
        const cur = wm.files[wm.selectedIndex];
        if (cur) {
          const nextRev = !cur.reviewed;
          wm.files[wm.selectedIndex] = { ...cur, reviewed: nextRev };
          wm.statusNotice = `${nextRev ? 'Marked reviewed' : 'Cleared reviewed'}: ${cur.path}`;
          renderNow();
        }
      } else if (ev.char === 'g') {
        wm.commitMode = true;
        wm.commitDraft = '';
        renderNow();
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
      if (ev.ctrl && ev.name === 'u') {
        wm.query = '';
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
        renderNow();
      } else if (nav === 'choose' || ev.name === 'return') {
        const item = filtered[wm.selectedIndex];
        closeModal(null);
        if (item) {
          const savedPath = bookmarks.savedFileFor(item.key);
          if (savedPath) {
            try {
              const content = readSafeSavedBookmarkFile(bookmarks.savedDir, savedPath);
              void copyToClipboard(content, { writeTerminal: writeStdout, cwd })
                .then((outcome) => setTransientStatus(formatCopyReceipt(outcome, `bookmark "${item.key}"`)))
                .catch(() => setTransientStatus(`Clipboard copy failed for bookmark "${item.key}"`));
            } catch {
              setTransientStatus(`Refused unsafe or unreadable bookmark path for "${item.key}"`);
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
        if (ev.char === 'y' || ev.char === 'Y' || ev.char === 'd' || ev.name === 'return') {
          const id = wm.confirmRemoveId;
          wm.confirmRemoveId = undefined;
          renderNow();
          void client.call('mcp.servers.remove', { id })
            .then(() => {
              if (activeWorkspaceModal?.kind === 'mcp') {
                activeWorkspaceModal.servers = activeWorkspaceModal.servers.filter((s) => s.id !== id);
                activeWorkspaceModal.selectedIndex = Math.max(
                  0,
                  Math.min(activeWorkspaceModal.selectedIndex, activeWorkspaceModal.servers.length - 1),
                );
                activeWorkspaceModal.statusNotice = `Removed MCP server "${id}"`;
              }
              setTransientStatus(`Removed MCP server "${id}"`);
              renderNow();
            })
            .catch((err) => {
              const msg = `MCP remove failed: ${err instanceof Error ? err.message : String(err)}`;
              if (activeWorkspaceModal === wm) wm.statusNotice = msg;
              setTransientStatus(msg);
              renderNow();
            });
        } else if (ev.char === 'n' || ev.char === 'N') {
          wm.confirmRemoveId = undefined;
          renderNow();
        }
        return;
      }
      if (wm.mode === 'form') {
        if (ev.name === 'tab') {
          wm.formField = ((wm.formField + (ev.shift ? 3 : 1)) % 4) as 0 | 1 | 2 | 3;
          renderNow();
        } else if (ev.name === 'up') {
          wm.formField = ((wm.formField + 3) % 4) as 0 | 1 | 2 | 3;
          renderNow();
        } else if (ev.name === 'down') {
          wm.formField = ((wm.formField + 1) % 4) as 0 | 1 | 2 | 3;
          renderNow();
        } else if ((ev.char === ' ' || ev.name === 'left' || ev.name === 'right') && (wm.formField === 1 || wm.formField === 2)) {
          if (wm.formField === 1) {
            wm.form.scope = wm.form.scope === 'project' ? 'global' : 'project';
          } else {
            const transports: ReadonlyArray<'stdio' | 'http' | 'sse'> = ['stdio', 'http', 'sse'];
            const idx = transports.indexOf(wm.form.transport);
            const delta = ev.name === 'left' ? transports.length - 1 : 1;
            wm.form.transport = transports[(idx + delta) % transports.length]!;
          }
          renderNow();
        } else if (ev.name === 'return') {
          const id = wm.form.name.trim();
          const target = wm.form.target.trim();
          const editingId = wm.editingId;
          if (id && target) {
            const rpcPayload = wm.form.transport === 'stdio'
              ? { id, transport: 'stdio' as const, command: parseEditorCommand(target), cwd }
              : { id, transport: wm.form.transport, url: target };
            const saveFlow = async (): Promise<void> => {
              if (editingId === id) {
                // Atomic in-place upsert: preserves existing secrets and never disconnects before replacement connects
                await client.call('mcp.servers.add', { ...rpcPayload, replace: true });
              } else if (editingId && editingId !== id) {
                // Rename: add new entry FIRST and only remove old entry after replacement succeeds
                await client.call('mcp.servers.add', rpcPayload);
                await client.call('mcp.servers.remove', { id: editingId }).catch(() => {});
              } else {
                await client.call('mcp.servers.add', rpcPayload);
              }
            };
            void saveFlow()
              .then(() => {
                const msg = `${editingId ? 'Updated' : 'Connected & saved'} MCP server "${id}"`;
                if (activeWorkspaceModal?.kind === 'mcp') {
                  activeWorkspaceModal.servers = [
                    ...activeWorkspaceModal.servers.filter((s) => s.id !== id && s.id !== editingId),
                    {
                      id,
                      scope: wm.form.scope,
                      transport: wm.form.transport,
                      status: 'connected',
                      toolCount: 0,
                      target,
                    },
                  ];
                  activeWorkspaceModal.selectedIndex = Math.max(
                    0,
                    Math.min(activeWorkspaceModal.selectedIndex, activeWorkspaceModal.servers.length - 1),
                  );
                  activeWorkspaceModal.mode = 'browse';
                  activeWorkspaceModal.editingId = undefined;
                  activeWorkspaceModal.statusNotice = msg;
                }
                setTransientStatus(msg);
                renderNow();
              })
              .catch((err) => {
                setTransientStatus(`MCP save failed: ${err instanceof Error ? err.message : String(err)}`);
                renderNow();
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
          else if (wm.formField === 3) wm.form.target += ev.char;
          renderNow();
        }
        return;
      }
      const filtered = filterMcpServers(wm.servers, wm.query);
      if (ev.ctrl && ev.name === 'u') {
        wm.query = '';
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
        wm.statusNotice = undefined;
        renderNow();
      } else if (ev.ctrl && ev.name === 'n') {
        wm.mode = 'form';
        wm.editingId = undefined;
        wm.form = { name: '', scope: 'project', transport: 'stdio', target: '' };
        wm.formField = 0;
        renderNow();
      } else if (ev.ctrl && ev.name === 'e') {
        const cur = filtered[wm.selectedIndex];
        if (cur) {
          wm.mode = 'form';
          wm.editingId = cur.id;
          wm.form = { name: cur.id, scope: cur.scope, transport: cur.transport, target: cur.target };
          wm.formField = 0;
          renderNow();
        }
      } else if (ev.name === 'delete' || (ev.ctrl && ev.name === 'd')) {
        const cur = filtered[wm.selectedIndex];
        if (cur) {
          wm.confirmRemoveId = cur.id;
          renderNow();
        }
      } else if (ev.ctrl && ev.name === 'o') {
        void client.call<{ imported?: string[]; warnings?: string[] }>('mcp.servers.importProjectConfig', { workspaceRoot: cwd })
          .then(async (imp) => {
            const mcpRes = await client.call<{
              servers: Array<{ id: string; transport?: string; toolCount?: number; status?: string; target?: string }>;
            }>('mcp.servers.list', {}).catch(() => ({ servers: [] }));
            const count = imp?.imported?.length ?? 0;
            const warn = imp?.warnings?.[0];
            const msg = count > 0
              ? `Imported ${count} MCP server${count === 1 ? '' : 's'} from .mcp.json`
              : (warn ?? 'No servers imported from .mcp.json');
            if (activeWorkspaceModal?.kind === 'mcp') {
              activeWorkspaceModal.servers = (mcpRes.servers ?? []).map((s) => ({
                id: s.id,
                scope: 'project',
                transport: s.transport === 'http' ? 'http' : s.transport === 'sse' || s.transport === 'http-sse' ? 'sse' : 'stdio',
                status: s.status === 'error' ? 'error' : s.status === 'disconnected' ? 'disconnected' : 'connected',
                toolCount: s.toolCount ?? 0,
                target: s.target ?? '',
              }));
              activeWorkspaceModal.selectedIndex = Math.min(activeWorkspaceModal.selectedIndex, Math.max(0, activeWorkspaceModal.servers.length - 1));
              activeWorkspaceModal.statusNotice = msg;
            }
            setTransientStatus(msg);
            renderNow();
          })
          .catch((err) => {
            const msg = `MCP import failed: ${err instanceof Error ? err.message : String(err)}`;
            if (activeWorkspaceModal === wm) wm.statusNotice = msg;
            setTransientStatus(msg);
            renderNow();
          });
      } else if (ev.ctrl && ev.name === 'r') {
        void client.call<{
          servers: Array<{ id: string; transport?: string; toolCount?: number; status?: string; target?: string }>;
        }>('mcp.servers.list', {})
          .then((mcpRes) => {
            const msg = `Reloaded MCP runtime (${(mcpRes.servers ?? []).length} servers)`;
            if (activeWorkspaceModal?.kind === 'mcp') {
              activeWorkspaceModal.servers = (mcpRes.servers ?? []).map((s) => ({
                id: s.id,
                scope: 'project',
                transport: s.transport === 'http' ? 'http' : s.transport === 'sse' || s.transport === 'http-sse' ? 'sse' : 'stdio',
                status: s.status === 'error' ? 'error' : s.status === 'disconnected' ? 'disconnected' : 'connected',
                toolCount: s.toolCount ?? 0,
                target: s.target ?? '',
              }));
              activeWorkspaceModal.selectedIndex = Math.min(activeWorkspaceModal.selectedIndex, Math.max(0, activeWorkspaceModal.servers.length - 1));
              activeWorkspaceModal.statusNotice = msg;
            }
            setTransientStatus(msg);
          })
          .catch((err) => {
            const msg = `MCP reload failed: ${err instanceof Error ? err.message : String(err)}`;
            if (activeWorkspaceModal === wm) wm.statusNotice = msg;
            setTransientStatus(msg);
          });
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
      const view = resolveModelWorkspaceView(wm);
      const flat = view.flat;
      if (ev.ctrl && ev.name === 'r') {
        triggerModelWorkspaceRefresh(wm, true);
        return;
      }
      if (ev.ctrl && ev.name === 'p') {
        const focused = flat[Math.max(0, Math.min(flat.length - 1, wm.selectedIndex))];
        const targetProv = wm.selectedProvider
          ?? (focused?.kind === 'provider' ? focused.provider.id : focused?.model.provider);
        void openWorkspaceModal(
          'providers',
          targetProv && targetProv !== 'multi' ? { initialQuery: targetProv } : undefined,
        );
        return;
      }
      if (ev.ctrl && ev.name === 'u') {
        wm.query = '';
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if ((nav === 'move-left' || ev.name === 'left') && wm.selectedProvider && wm.query === '') {
        wm.selectedProvider = null;
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        renderNow();
        return;
      }
      if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        if (flat.length === 0) {
          wm.selectedIndex = 0;
        } else if (ev.name === 'home') {
          wm.selectedIndex = 0;
        } else if (ev.name === 'pageup') {
          wm.selectedIndex = Math.max(0, wm.selectedIndex - 5);
        } else {
          wm.selectedIndex = (wm.selectedIndex - 1 + flat.length) % flat.length;
        }
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        if (flat.length === 0) {
          wm.selectedIndex = 0;
        } else if (ev.name === 'end') {
          wm.selectedIndex = flat.length - 1;
        } else if (ev.name === 'pagedown') {
          wm.selectedIndex = Math.min(flat.length - 1, wm.selectedIndex + 5);
        } else {
          wm.selectedIndex = (wm.selectedIndex + 1) % flat.length;
        }
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'choose' || ev.name === 'return') {
        const chosen = flat[Math.max(0, Math.min(flat.length - 1, wm.selectedIndex))];
        if (!chosen) return;
        if (chosen.kind === 'provider') {
          wm.selectedProvider = chosen.provider.id;
          wm.query = '';
          wm.selectedIndex = 0;
          wm.statusNotice = undefined;
          renderNow();
          return;
        }
        closeModal(null);
        void client.call('session.update', { sessionId: activeSessionId, model: chosen.model.id })
          .then(() => {
            void client.call('settings.set', { key: 'model.default', value: chosen.model.id }).catch(() => {});
            setTransientStatus(`Model set to "${chosen.model.id}"`);
          })
          .catch((err) => setTransientStatus(`Model error: ${err instanceof Error ? err.message : String(err)}`));
      } else if (ev.ctrl && ev.name === 'g') {
        const order: readonly ModelGroupBy[] = ['provider', 'family', 'pricingTier', 'qualityTier'];
        wm.groupBy = order[(order.indexOf(wm.groupBy) + 1) % order.length]!;
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.name === 'tab') {
        const cats: readonly ModelCategoryFilter[] = ['all', 'free', 'paid', 'subscription'];
        const delta = ev.shift ? cats.length - 1 : 1;
        wm.categoryFilter = cats[(cats.indexOf(wm.categoryFilter) + delta) % cats.length]!;
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.ctrl && ev.name === 'a') {
        wm.availableOnly = !wm.availableOnly;
        wm.selectedIndex = 0;
        renderNow();
      } else if (ev.name === 'backspace') {
        if (wm.query.length > 0) {
          wm.query = wm.query.slice(0, -1);
          wm.selectedIndex = 0;
          renderNow();
        } else if (wm.selectedProvider) {
          wm.selectedProvider = null;
          wm.selectedIndex = 0;
          renderNow();
        }
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        wm.query += ev.char;
        wm.selectedIndex = 0;
        renderNow();
      }
      return;
    }

    if (wm.kind === 'providers') {
      const filtered = filterProviderModalEntries(wm.providers, wm.query, wm.filter);
      const focused = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (wm.mode === 'set-key') {
        if (ev.name === 'return') {
          const val = wm.keyDraft.trim();
          wm.mode = 'browse';
          wm.keyDraft = '';
          if (focused && val) {
            const keyName = focused.apiKeyEnv ?? `${focused.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
            wm.statusNotice = `Saving ${keyName} & refreshing models…`;
            wm.refreshing = true;
            renderNow();
            void client.call('secrets.set', { key: keyName, value: val })
              .then(async () => {
                await client.call('models.refresh', { force: true, providerId: focused.id }).catch(() => {});
                const updated = await loadProvidersForModal();
                if (activeWorkspaceModal === wm) {
                  wm.providers = updated;
                  wm.refreshing = false;
                  wm.statusNotice = `✓ Saved ${keyName} and refreshed ${focused.displayName}`;
                  renderNow();
                }
              })
              .catch((err) => {
                if (activeWorkspaceModal === wm) {
                  wm.refreshing = false;
                  wm.statusNotice = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
                  renderNow();
                }
              });
          } else {
            renderNow();
          }
          return;
        }
        if (ev.name === 'backspace') {
          wm.keyDraft = wm.keyDraft.slice(0, -1);
          renderNow();
          return;
        }
        if (ev.ctrl && ev.name === 'u') {
          wm.keyDraft = '';
          renderNow();
          return;
        }
        if (ev.char && !ev.ctrl && !ev.alt) {
          wm.keyDraft += ev.char;
          renderNow();
        }
        return;
      }
      if (wm.mode === 'oauth-pending') {
        const oi = wm.oauthInfo;
        if (ev.ctrl && ev.name === 'y' && oi) {
          const toCopy = oi.kind === 'device-code' ? (oi.userCode ?? oi.verificationUri ?? '') : (oi.authorizationUrl ?? '');
          if (toCopy) {
            void copyToClipboard(toCopy, { writeTerminal: writeStdout, cwd })
              .then(() => {
                if (activeWorkspaceModal === wm) {
                  wm.statusNotice = oi.kind === 'device-code' ? `✓ Copied code "${toCopy}"` : '✓ Copied sign-in URL to clipboard';
                  renderNow();
                }
              })
              .catch(() => {});
          }
          return;
        }
        if (oi && oi.kind !== 'device-code') {
          if (ev.name === 'return') {
            const rawCode = wm.codeDraft.trim();
            if (!rawCode) return;
            wm.statusNotice = 'Completing OAuth sign-in…';
            renderNow();
            void client.call<{ status: string; message?: string }>('auth.subscription.complete', {
              flowId: oi.flowId,
              codeOrUrl: rawCode,
            })
              .then(async (res) => {
                if (activeWorkspaceModal !== wm) return;
                stopSubscriptionPoll();
                wm.mode = 'browse';
                wm.oauthInfo = undefined;
                wm.codeDraft = '';
                wm.providers = await loadProvidersForModal();
                wm.statusNotice = res.message ?? `✓ Signed in to ${oi.provider}`;
                renderNow();
              })
              .catch((err) => {
                if (activeWorkspaceModal === wm) {
                  wm.statusNotice = `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`;
                  renderNow();
                }
              });
            return;
          }
          if (ev.name === 'backspace') {
            wm.codeDraft = wm.codeDraft.slice(0, -1);
            renderNow();
            return;
          }
          if (ev.ctrl && ev.name === 'u') {
            wm.codeDraft = '';
            renderNow();
            return;
          }
          if (ev.char && !ev.ctrl && !ev.alt) {
            wm.codeDraft += ev.char;
            renderNow();
          }
        }
        return;
      }
      if (ev.ctrl && ev.name === 'u') {
        wm.query = '';
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (ev.ctrl && ev.name === 'x' && focused) {
        if (focused.subscriptionProvider) {
          void client.call('auth.subscription.logout', { provider: focused.subscriptionProvider })
            .then(async () => {
              if (activeWorkspaceModal !== wm) return;
              wm.providers = await loadProvidersForModal();
              wm.statusNotice = `Signed out of ${focused.displayName}`;
              renderNow();
            })
            .catch((err) => {
              if (activeWorkspaceModal === wm) {
                wm.statusNotice = `Sign-out failed: ${err instanceof Error ? err.message : String(err)}`;
                renderNow();
              }
            });
        } else if (focused.apiKeyEnv) {
          void client.call('secrets.delete', { key: focused.apiKeyEnv })
            .then(async () => {
              if (activeWorkspaceModal !== wm) return;
              wm.providers = await loadProvidersForModal();
              wm.statusNotice = `Removed ${focused.apiKeyEnv}`;
              renderNow();
            })
            .catch(() => {});
        }
        return;
      }
      if (ev.ctrl && ev.name === 'o') {
        void openWorkspaceModal('model', focused ? { initialQuery: focused.id } : undefined);
        return;
      }
      if (ev.ctrl && ev.name === 'r') {
        wm.refreshing = true;
        wm.statusNotice = focused ? `⟳ Refreshing live models for ${focused.displayName}…` : '⟳ Refreshing live models…';
        renderNow();
        void client.call<RpcModelCatalogResponse>('models.refresh', {
          force: true,
          ...(focused ? { providerId: focused.id } : {}),
        })
          .then(async () => {
            const updated = await loadProvidersForModal();
            if (activeWorkspaceModal === wm) {
              wm.providers = updated;
              wm.refreshing = false;
              wm.statusNotice = focused ? `✓ Refreshed ${focused.displayName}` : '✓ Refreshed all configured providers';
              renderNow();
            }
          })
          .catch(() => {
            if (activeWorkspaceModal === wm) {
              wm.refreshing = false;
              wm.statusNotice = 'Refresh unavailable — using cached catalog';
              renderNow();
            }
          });
        return;
      }
      if (ev.name === 'tab') {
        const order: readonly ProviderFilterTab[] = ['all', 'subscriptions', 'configured', 'unconfigured'];
        const delta = ev.shift ? order.length - 1 : 1;
        wm.filter = order[(order.indexOf(wm.filter) + delta) % order.length]!;
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'choose' || ev.name === 'return') {
        if (!focused) return;
        if (focused.subscriptionProvider) {
          startSubscriptionAuthFlow(wm, focused.subscriptionProvider);
        } else if (focused.localOnly) {
          void openWorkspaceModal('model', { initialQuery: focused.id });
        } else {
          wm.mode = 'set-key';
          wm.keyDraft = '';
          wm.statusNotice = undefined;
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

    if (wm.kind === 'drivers') {
      if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, wm.drivers.length - 1), wm.selectedIndex + step);
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'choose' || ev.name === 'return') {
        const picked = wm.drivers[wm.selectedIndex];
        if (!picked) return;
        if (picked.e2eTestingPaused || picked.id === 'antigravity') {
          wm.statusNotice = 'Antigravity driver is paused pending Terms of Service clarification.';
          renderNow();
          return;
        }
        closeModal(null);
        void client.call('session.update', { sessionId: activeSessionId, driverId: picked.id as DriverId })
          .then(() => {
            void client.call('settings.set', { key: 'drivers.default', value: picked.id }).catch(() => {});
            setTransientStatus(`Session harness switched to "${picked.displayName}"`);
          })
          .catch((err) => setTransientStatus(`Driver switch error: ${err instanceof Error ? err.message : String(err)}`));
      }
      return;
    }

    if (wm.kind === 'permissions') {
      if (wm.addingNeverRun) {
        if (ev.name === 'return') {
          const pattern = wm.neverRunDraft.trim();
          wm.addingNeverRun = false;
          wm.neverRunDraft = '';
          if (pattern) {
            void client.call('permissions.neverRun.add', { pattern })
              .then(async () => {
                const nr = await client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.list', {}).catch(() => ({ patterns: wm.neverRun }));
                if (activeWorkspaceModal === wm) {
                  wm.neverRun = nr.patterns ?? [];
                  wm.statusNotice = `Added hard-deny pattern "${pattern}"`;
                  renderNow();
                }
              })
              .catch((err) => {
                if (activeWorkspaceModal === wm) {
                  wm.statusNotice = `Add failed: ${err instanceof Error ? err.message : String(err)}`;
                  renderNow();
                }
              });
          } else {
            renderNow();
          }
          return;
        }
        if (ev.name === 'backspace') {
          wm.neverRunDraft = wm.neverRunDraft.slice(0, -1);
          renderNow();
          return;
        }
        if (ev.ctrl && ev.name === 'u') {
          wm.neverRunDraft = '';
          renderNow();
          return;
        }
        if (ev.char && !ev.ctrl && !ev.alt) {
          wm.neverRunDraft += ev.char;
          renderNow();
        }
        return;
      }
      const tabsOrder: readonly PermissionsTab[] = ['rules', 'never-run', 'exposure'];
      const listLen = wm.tab === 'rules' ? wm.rules.length : wm.tab === 'never-run' ? wm.neverRun.length : wm.exposures.length;
      if (ev.name === 'tab' || ev.name === 'left' || ev.name === 'right') {
        const delta = ev.name === 'left' || (ev.name === 'tab' && ev.shift) ? tabsOrder.length - 1 : 1;
        wm.tab = tabsOrder[(tabsOrder.indexOf(wm.tab) + delta) % tabsOrder.length]!;
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, listLen - 1), wm.selectedIndex + step);
        renderNow();
      } else if (wm.tab === 'never-run' && ev.char === 'a') {
        wm.addingNeverRun = true;
        wm.neverRunDraft = '';
        wm.statusNotice = undefined;
        renderNow();
      } else if (wm.tab === 'exposure' && ev.char === 'c') {
        void client.call<{ cleared: boolean }>('exposure.clear', { sessionId: activeSessionId })
          .then((res) => {
            if (activeWorkspaceModal === wm) {
              wm.exposures = [];
              wm.selectedIndex = 0;
              wm.statusNotice = res.cleared ? 'Cleared untrusted external-content exposure.' : 'No active exposure to clear.';
              renderNow();
            }
          })
          .catch((err) => {
            if (activeWorkspaceModal === wm) {
              wm.statusNotice = `Clear failed: ${err instanceof Error ? err.message : String(err)}`;
              renderNow();
            }
          });
      } else if ((ev.char === 'd' || ev.name === 'delete') && wm.tab === 'rules') {
        const target = wm.rules[wm.selectedIndex];
        if (target) {
          void client.call('permissions.rules.revoke', { id: target.id })
            .then(() => {
              if (activeWorkspaceModal === wm) {
                wm.rules = wm.rules.filter((r) => r.id !== target.id);
                wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, wm.rules.length - 1));
                wm.statusNotice = `Revoked rule for "${target.toolName}"`;
                renderNow();
              }
            })
            .catch((err) => {
              if (activeWorkspaceModal === wm) {
                wm.statusNotice = `Revoke failed: ${err instanceof Error ? err.message : String(err)}`;
                renderNow();
              }
            });
        }
      } else if ((ev.char === 'd' || ev.name === 'delete') && wm.tab === 'never-run') {
        const target = wm.neverRun[wm.selectedIndex];
        if (target) {
          void client.call('permissions.neverRun.remove', { id: target.id })
            .then(() => {
              if (activeWorkspaceModal === wm) {
                wm.neverRun = wm.neverRun.filter((n) => n.id !== target.id);
                wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, wm.neverRun.length - 1));
                wm.statusNotice = `Removed pattern "${target.pattern}"`;
                renderNow();
              }
            })
            .catch((err) => {
              if (activeWorkspaceModal === wm) {
                wm.statusNotice = `Remove failed: ${err instanceof Error ? err.message : String(err)}`;
                renderNow();
              }
            });
        }
      }
      return;
    }

    if (wm.kind === 'inspector') {
      const filtered = filterInspectorItems(wm.items, wm.query);
      const focused = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (ev.ctrl && ev.name === 'u') {
        wm.query = '';
        wm.selectedIndex = 0;
        renderNow();
        return;
      }
      if (ev.ctrl && ev.name === 'r') {
        wm.statusNotice = 'Refreshing…';
        renderNow();
        const refreshTask = wm.resourceKind === 'skills'
          ? callAutoEnableRpc('mod-skills', 'skills.discover', { rootDir: cwd }).catch(() => {}).then(() => loadResourceInspector(wm.resourceKind))
          : loadResourceInspector(wm.resourceKind);
        void refreshTask.then((fresh) => {
          if (activeWorkspaceModal === wm) {
            wm.items = fresh.items;
            wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, fresh.items.length - 1));
            wm.statusNotice = `✓ Refreshed (${fresh.items.length} items)`;
            renderNow();
          }
        });
        return;
      }
      if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
        wm.statusNotice = undefined;
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
        wm.statusNotice = undefined;
        renderNow();
      } else if ((nav === 'choose' || ev.name === 'return') && focused) {
        if (wm.resourceKind === 'schedules') {
          const nextEnabled = focused.status !== 'ok';
          void callAutoEnableRpc('mod-schedules', 'schedules.toggle', { id: focused.id, enabled: nextEnabled })
            .then(async () => {
              const fresh = await loadResourceInspector('schedules');
              if (activeWorkspaceModal === wm) {
                wm.items = fresh.items;
                wm.statusNotice = `${focused.label}: ${nextEnabled ? 'enabled' : 'disabled'}`;
                renderNow();
              }
            })
            .catch((err) => {
              if (activeWorkspaceModal === wm) { wm.statusNotice = `Toggle failed: ${err instanceof Error ? err.message : String(err)}`; renderNow(); }
            });
        } else if (wm.resourceKind === 'workflows') {
          void callAutoEnableRpc<{ runId: string; status: string }>('mod-workflows', 'workflows.run', { workflowId: focused.id })
            .then((run) => {
              if (activeWorkspaceModal === wm) {
                wm.statusNotice = `Run ${run.runId}: ${run.status}`;
                renderNow();
              }
            })
            .catch((err) => {
              if (activeWorkspaceModal === wm) { wm.statusNotice = `Run failed: ${err instanceof Error ? err.message : String(err)}`; renderNow(); }
            });
        } else if (wm.resourceKind === 'skills') {
          void callAutoEnableRpc<{ content: string }>('mod-skills', 'skills.read', { id: focused.id })
            .then((res) => {
              if (activeWorkspaceModal === wm) {
                const lines = stripAllAnsi(res.content).split(/\r?\n/).slice(0, 14);
                wm.items = wm.items.map((item) => item.id === focused.id ? { ...item, detailLines: lines } : item);
                wm.statusNotice = `Loaded ${focused.label}`;
                renderNow();
              }
            })
            .catch((err) => {
              if (activeWorkspaceModal === wm) { wm.statusNotice = `Read failed: ${err instanceof Error ? err.message : String(err)}`; renderNow(); }
            });
        } else if (wm.resourceKind === 'checkpoints') {
          const cps = client.getState().checkpointsBySession[activeSessionId] ?? [];
          const target = cps.find((c) => c.id === focused.id);
          if (target) {
            closeModal(null);
            void client.call('git.checkpoint.restore', { cwd, checkpoint: target })
              .then(() => setTransientStatus(`Restored checkpoint ${target.id}`))
              .catch((err) => setTransientStatus(`Restore failed: ${err instanceof Error ? err.message : String(err)}`));
          }
        }
      } else if (((ev.ctrl && ev.name === 'd') || ev.name === 'delete') && focused) {
        const doDelete = async (): Promise<void> => {
          if (wm.resourceKind === 'memory') await callAutoEnableRpc('mod-memory', 'memory.delete', { id: focused.id });
          else if (wm.resourceKind === 'knowledge') await callAutoEnableRpc('mod-knowledge', 'knowledge.deleteNode', { id: focused.id });
          else if (wm.resourceKind === 'hooks') await callAutoEnableRpc('mod-hooks', 'hooks.remove', { id: focused.id });
          else if (wm.resourceKind === 'schedules') await callAutoEnableRpc('mod-schedules', 'schedules.delete', { id: focused.id });
          else if (wm.resourceKind === 'templates') await callAutoEnableRpc('mod-templates', 'templates.delete', { id: focused.id });
          else if (wm.resourceKind === 'browser') await callAutoEnableRpc('mod-browser', 'browser.close', { pageId: focused.id });
          else if (wm.resourceKind === 'worktrees') await client.call('git.worktree.remove', { repoRoot: cwd, worktreePath: focused.id });
          else return;
          const fresh = await loadResourceInspector(wm.resourceKind);
          if (activeWorkspaceModal === wm) {
            wm.items = fresh.items;
            wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, fresh.items.length - 1));
            wm.statusNotice = `Removed "${focused.label}"`;
            renderNow();
          }
        };
        void doDelete().catch((err) => {
          if (activeWorkspaceModal === wm) { wm.statusNotice = `Remove failed: ${err instanceof Error ? err.message : String(err)}`; renderNow(); }
        });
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
          fields[wm.selectedIndex] = { ...f, value: !f.value, dirty: true, validationError: undefined };
        } else if (f.id === 'autonomy') {
          const curIdx = AUTONOMY_LEVELS.indexOf(f.value as AutonomyLevel);
          const next = AUTONOMY_LEVELS[(curIdx + 1) % AUTONOMY_LEVELS.length]!;
          fields[wm.selectedIndex] = { ...f, value: next, dirty: true, validationError: undefined };
        } else if (f.id === 'driver') {
          const allowed: readonly DriverId[] = DRIVER_IDS.filter((d) => d !== 'antigravity');
          const curIdx = allowed.indexOf(f.value as DriverId);
          fields[wm.selectedIndex] = { ...f, value: allowed[(curIdx + 1) % allowed.length]!, dirty: true, validationError: undefined };
        } else if (f.id === 'theme') {
          const themeChoices = ['auto', ...getAllTuiThemes(dataDir).map((t) => t.id)];
          const curIdx = themeChoices.indexOf(String(f.value));
          fields[wm.selectedIndex] = { ...f, value: themeChoices[(curIdx + 1) % themeChoices.length]!, dirty: true, validationError: undefined };
        } else if (f.id === 'model.reasoningEffort') {
          const curIdx = REASONING_EFFORTS.indexOf(String(f.value) as (typeof REASONING_EFFORTS)[number]);
          fields[wm.selectedIndex] = { ...f, value: REASONING_EFFORTS[(curIdx + 1) % REASONING_EFFORTS.length]!, dirty: true, validationError: undefined };
        } else if (f.id === 'model') {
          const quickModels = ['auto', 'gpt-5', 'claude-sonnet-4-6', 'gemini-2.5-pro', 'o3'];
          const curIdx = quickModels.indexOf(String(f.value));
          fields[wm.selectedIndex] = { ...f, value: quickModels[(curIdx + 1) % quickModels.length]!, dirty: true, validationError: undefined };
        } else if (ev.char === ' ' && typeof f.value === 'string' && f.kind === 'text') {
          fields[wm.selectedIndex] = { ...f, value: `${f.value} `, dirty: true, validationError: undefined };
        }
        renderNow();
      }
    } else if (ev.name === 'backspace') {
      const f = fields[wm.selectedIndex];
      if (f && typeof f.value === 'string' && (f.kind === 'text' || f.kind === 'masked' || f.kind === 'modelPicker')) {
        fields[wm.selectedIndex] = { ...f, value: f.value.slice(0, -1), dirty: true, validationError: undefined };
        renderNow();
      }
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      const f = fields[wm.selectedIndex];
      if (f && typeof f.value === 'string' && (f.kind === 'text' || f.kind === 'masked' || f.kind === 'modelPicker')) {
        fields[wm.selectedIndex] = { ...f, value: f.value + ev.char, dirty: true, validationError: undefined };
        renderNow();
      }
    } else if (ev.ctrl && ev.name === 's') {
      const allowedDrivers: readonly DriverId[] = DRIVER_IDS.filter((d) => d !== 'antigravity');
      const allowedThemes = ['auto', 'system', ...getAllTuiThemes(dataDir).map((t) => t.id)];
      let firstInvalid: { readonly topicIdx: number; readonly fieldIdx: number; readonly label: string; readonly error: string } | null = null;

      for (let tIdx = 0; tIdx < ONBOARDING_TOPICS.length; tIdx += 1) {
        const topicKey = ONBOARDING_TOPICS[tIdx]!;
        const topicFields = wm.fieldsByTopic[topicKey] ?? [];
        for (let fIdx = 0; fIdx < topicFields.length; fIdx += 1) {
          const f = topicFields[fIdx]!;
          if (!f.dirty) {
            if (f.validationError) topicFields[fIdx] = { ...f, validationError: undefined };
            continue;
          }
          let validationError: string | undefined;
          if (f.id === 'driver') {
            const val = typeof f.value === 'string' ? f.value.trim() : '';
            if (!allowedDrivers.includes(val as DriverId)) {
              validationError = `Invalid driver "${val}". Allowed: ${allowedDrivers.join(', ')}`;
            }
          } else if (f.id === 'autonomy') {
            const val = typeof f.value === 'string' ? f.value.trim() : '';
            if (!parseAutonomyLevel(val)) {
              validationError = `Invalid autonomy "${val}". Allowed: ${AUTONOMY_LEVELS.join(', ')}`;
            }
          } else if (f.id === 'model.reasoningEffort') {
            const val = typeof f.value === 'string' ? f.value.trim() : '';
            if (!REASONING_EFFORTS.includes(val as (typeof REASONING_EFFORTS)[number])) {
              validationError = `Invalid reasoning effort "${val}". Allowed: ${REASONING_EFFORTS.join(', ')}`;
            }
          } else if (f.id === 'context.autoCompactThreshold') {
            const val = typeof f.value === 'string' ? f.value.trim() : '';
            const num = Number(val);
            if (!/^\d+$/.test(val) || !Number.isInteger(num) || num < 1 || num > 100) {
              validationError = `Invalid auto-compact threshold "${val}". Enter an integer percentage from 1 to 100.`;
            }
          } else if (f.id === 'theme') {
            const val = typeof f.value === 'string' ? f.value.trim() : '';
            if (!allowedThemes.includes(val)) {
              validationError = `Invalid theme "${val}". Allowed: ${allowedThemes.join(', ')}`;
            }
          }
          topicFields[fIdx] = { ...f, validationError };
          if (validationError && !firstInvalid) {
            firstInvalid = { topicIdx: tIdx, fieldIdx: fIdx, label: f.label, error: validationError };
          }
        }
      }

      if (firstInvalid) {
        wm.topicIndex = firstInvalid.topicIdx;
        wm.selectedIndex = firstInvalid.fieldIdx;
        setTransientStatus(`Validation error (${firstInvalid.label}): ${firstInvalid.error}`);
        renderNow();
        return;
      }

      const saveTasks: Array<{
        readonly topicIdx: number;
        readonly fieldIdx: number;
        readonly label: string;
        readonly run: () => Promise<unknown>;
        readonly onSuccess?: () => void;
      }> = [];

      for (let tIdx = 0; tIdx < ONBOARDING_TOPICS.length; tIdx += 1) {
        const topicKey = ONBOARDING_TOPICS[tIdx]!;
        const topicFields = wm.fieldsByTopic[topicKey] ?? [];
        for (let fIdx = 0; fIdx < topicFields.length; fIdx += 1) {
          const f = topicFields[fIdx]!;
          if (!f.dirty) continue;
          if (f.id === 'driver' && typeof f.value === 'string') {
            const driverVal = f.value.trim() as DriverId;
            saveTasks.push({
              topicIdx: tIdx,
              fieldIdx: fIdx,
              label: f.label,
              run: () => client.call('session.update', { sessionId: activeSessionId, driverId: driverVal }),
              onSuccess: () => { void client.call('settings.set', { key: 'drivers.default', value: driverVal }).catch(() => {}); },
            });
          } else if (f.id === 'model' && typeof f.value === 'string') {
            const nextModel = f.value.trim();
            const modelParam = !nextModel || nextModel === 'auto' ? null : nextModel;
            saveTasks.push({
              topicIdx: tIdx,
              fieldIdx: fIdx,
              label: f.label,
              run: () => client.call('session.update', { sessionId: activeSessionId, model: modelParam }),
              onSuccess: () => { void client.call('settings.set', { key: 'model.default', value: modelParam }).catch(() => {}); },
            });
          } else if (f.id === 'theme' && typeof f.value === 'string') {
            const nextTheme = f.value.trim();
            saveTasks.push({
              topicIdx: tIdx,
              fieldIdx: fIdx,
              label: f.label,
              run: () => client.call('settings.set', { key: 'display.theme', value: nextTheme }),
              onSuccess: () => { ioHooks.setThemeId(nextTheme); },
            });
          } else if (f.id === 'autonomy' && typeof f.value === 'string') {
            const parsedLvl = parseAutonomyLevel(f.value.trim());
            if (parsedLvl) {
              const mapped = autonomyLevelToPermissionMode(parsedLvl);
              saveTasks.push({
                topicIdx: tIdx,
                fieldIdx: fIdx,
                label: f.label,
                run: async () => {
                  await client.call('autonomy.set', { level: parsedLvl });
                  if (activeModeOverride !== undefined) {
                    await client.call('session.setOverrides', {
                      sessionId: activeSessionId,
                      permissionMode: mapped,
                      autonomyLevel: parsedLvl,
                    });
                  }
                },
                onSuccess: () => {
                  explicitAutonomyOverride = parsedLvl;
                  deps.onAutonomyLevelChanged?.(parsedLvl);
                  if (activeModeOverride !== undefined) {
                    activeModeOverride = mapped;
                    deps.onModeOverrideChanged?.(mapped);
                  }
                },
              });
            }
          } else {
            const settingVal = typeof f.value === 'string' ? f.value.trim() : f.value;
            saveTasks.push({
              topicIdx: tIdx,
              fieldIdx: fIdx,
              label: f.label,
              run: () => client.call('settings.set', { key: f.id, value: settingVal }),
            });
          }
        }
      }

      if (saveTasks.length === 0) {
        closeModal(null);
        setTransientStatus('No onboarding changes to save');
        return;
      }

      void Promise.allSettled(saveTasks.map((t) => t.run())).then((results) => {
        const failures: Array<{ readonly task: (typeof saveTasks)[number]; readonly error: string }> = [];
        for (let i = 0; i < results.length; i += 1) {
          const res = results[i]!;
          const task = saveTasks[i]!;
          const topicKey = ONBOARDING_TOPICS[task.topicIdx]!;
          const targetFields = wm.fieldsByTopic[topicKey];
          const curField = targetFields?.[task.fieldIdx];
          if (res.status === 'fulfilled') {
            task.onSuccess?.();
            if (targetFields && curField) {
              targetFields[task.fieldIdx] = { ...curField, dirty: false, validationError: undefined };
            }
          } else {
            const errMsg = res.reason instanceof Error ? res.reason.message : String(res.reason);
            failures.push({ task, error: errMsg });
            if (targetFields && curField) {
              targetFields[task.fieldIdx] = { ...curField, validationError: errMsg };
            }
          }
        }
        if (failures.length === 0) {
          if (activeWorkspaceModal === wm) {
            closeModal(null);
          }
          setTransientStatus('Saved Onboarding Wizard configuration');
          return;
        }
        const firstFail = failures[0]!;
        if (activeWorkspaceModal === wm) {
          wm.topicIndex = firstFail.task.topicIdx;
          wm.selectedIndex = firstFail.task.fieldIdx;
        }
        setTransientStatus(`Onboarding save failed (${failures.length}): ${firstFail.error}`);
        renderNow();
      });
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
      const entries = completeAtFileCandidates(partial, cwd, { rejectUnsafe: false });
      if (entries.length === 1) {
        const safeEntry = stripAllAnsi(entries[0]!);
        const nextBefore = `${before.slice(0, before.length - partial.length)}${safeEntry}`;
        composer.setValue(`${nextBefore}${after}`, nextBefore.length);
        renderNow();
      } else if (entries.length > 1) {
        setTransientStatus(`Matches: ${entries.slice(0, 5).map(sanitizeDisplayText).join(', ')}${entries.length > 5 ? '…' : ''}`);
      }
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

  let paletteProbeListener: ((chunk: string) => void) | null = null;
  let paletteProbeRunning = false;
  const applyLateOscReply = (reply: OscReplyEvent): void => {
    if (closed) return;
    const prev = probedPalette;
    const nextBg = reply.kind === 'bg' ? reply.hex : prev?.background;
    const nextFg = reply.kind === 'fg' ? reply.hex : prev?.foreground;
    const nextAnsi = {
      ...(prev?.ansi ?? {}),
      ...(reply.kind === 'ansi' && reply.ansiIndex !== undefined ? { [reply.ansiIndex]: reply.hex } : {}),
    };
    if (!nextBg && !nextFg && Object.keys(nextAnsi).length === 0) {
      return;
    }
    probedPalette = {
      mode: nextBg !== undefined ? classifyLuminance(nextBg) : (prev?.mode ?? 'dark'),
      ...(nextBg ? { background: nextBg } : {}),
      ...(nextFg ? { foreground: nextFg } : {}),
      ansi: nextAnsi,
    };
    rebuildTranscriptLines();
    renderNow();
  };

  const triggerPaletteProbe = (): void => {
    if (closed || paletteProbeRunning) return;
    if (process.env['TERM'] === 'dumb') return;
    if (!process.stdout.isTTY && !deps.subscribeStdin) return;
    paletteProbeRunning = true;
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
      paletteProbeRunning = false;
      if (closed) return;
      const prev = probedPalette;
      const nextBg = pal.background ?? prev?.background;
      const nextFg = pal.foreground ?? prev?.foreground;
      const nextAnsi = { ...(prev?.ansi ?? {}), ...pal.ansi };
      if (!nextBg && !nextFg && Object.keys(nextAnsi).length === 0) {
        return;
      }
      probedPalette = {
        mode: nextBg !== undefined ? classifyLuminance(nextBg) : (prev?.mode ?? 'dark'),
        ...(nextBg ? { background: nextBg } : {}),
        ...(nextFg ? { foreground: nextFg } : {}),
        ansi: nextAnsi,
      };
      rebuildTranscriptLines();
      renderNow();
    }).catch(() => {
      paletteProbeRunning = false;
    });
  };

  const applyAutonomyLevel = async (nextLvl: AutonomyLevel): Promise<void> => {
    explicitAutonomyOverride = nextLvl;
    deps.onAutonomyLevelChanged?.(nextLvl);
    const mappedMode = autonomyLevelToPermissionMode(nextLvl);
    if (activeModeOverride !== undefined) {
      activeModeOverride = mappedMode;
      deps.onModeOverrideChanged?.(mappedMode);
      await client.call('session.setOverrides', {
        sessionId: activeSessionId,
        permissionMode: mappedMode,
        autonomyLevel: nextLvl,
      }).catch(() => {});
    }
    const setRes = await client.call<{ fallbackActive?: boolean }>('autonomy.set', { level: nextLvl }).catch(() => null);
    if (setRes && typeof setRes.fallbackActive === 'boolean') {
      autonomyFallbackActive = setRes.fallbackActive;
    } else {
      refreshAutonomyFallback();
    }
    setTransientStatus(`Autonomy set to "${nextLvl}" (${mappedMode})`);
  };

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
      deps.onSessionChanged?.(id);
      workTreeFocus.leaveFocus();
      selection.clear();
      kbSelCursor = null;
      thinkingPartialLine = '';
      turnHadAnyStreamedDelta = false;
      turnActive = false;
      pendingTurnUsage = null;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      activeTools.clear();
      childSessionLanes.clear();
      sessionTouchedPaths.clear();
      deltaDedup.reset();
      mdStream.reset();
      compositor.scrollToBottom();
      hydrateSessionFolds(id);
      hydrateSessionTranscript(id);
      renderNow();
    },
    getThemeId: () => themeId,
    getTheme,
    setThemeId: (id: string) => {
      themeId = id;
      if (id === 'auto' || id === 'system') {
        triggerPaletteProbe();
      }
      rebuildTranscriptLines();
      renderNow();
    },
    getModeOverride: () => activeModeOverride,
    setModeOverride: (m: PermissionMode | undefined) => {
      activeModeOverride = m;
      explicitAutonomyOverride = m ? permissionModeToAutonomyLevel(m) : undefined;
      deps.onModeOverrideChanged?.(m);
      deps.onAutonomyLevelChanged?.(explicitAutonomyOverride);
      renderNow();
    },
    setAutonomyLevel: (lvl: AutonomyLevel, m?: PermissionMode) => {
      explicitAutonomyOverride = lvl;
      deps.onAutonomyLevelChanged?.(lvl);
      if (activeModeOverride !== undefined && m) {
        activeModeOverride = m;
        deps.onModeOverrideChanged?.(m);
      }
      renderNow();
    },
    getAgentPaneOpen: () => fleetPaneOpen,
    setAgentPaneOpen: (v: boolean) => {
      fleetPaneOpen = v;
      renderNow();
    },
    clearTranscript: () => {
      workTreeFocus.leaveFocus();
      selection.clear();
      kbSelCursor = null;
      transcriptBlocks.length = 0;
      transcriptLines.length = 0;
      workTreeEvents.length = 0;
      thinkingPartialLine = '';
      turnHadAnyStreamedDelta = false;
      turnActive = false;
      pendingTurnUsage = null;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      mdStream.reset();
      compositor.scrollToBottom();
      renderNow();
    },
    openPalette: async () => {
      await openCommandPalette();
    },
    openWorkspaceModal: async (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => {
      await openWorkspaceModal(kind, opts);
    },
    confirmAction: async (title: string, detail?: string): Promise<boolean> => {
      const choice = await openModalPicker({
        title,
        items: [
          { id: 'deny', label: 'Deny — cancel action', category: 'Safe', ...(detail ? { detail } : {}) },
          { id: 'allow', label: 'Allow — run once', category: 'Confirm', ...(detail ? { detail } : {}) },
        ],
      });
      return choice?.id === 'allow';
    },
    exitTui: () => {
      finishLoop?.();
    },
  };

  const openBlockActionsModal = async (): Promise<void> => {
    const blocks = extractTranscriptActionBlocks(transcriptBlocks);
    if (blocks.length === 0) {
      setTransientStatus('No assistant prose or code blocks in transcript yet');
      return;
    }
    const pickedBlock = await openModalPicker({
      title: 'Transcript Block Actions (Copy / Save / Bookmark)',
      items: blocks.map((b) => ({
        id: b.id,
        label: b.label,
        category: b.kind === 'code' ? 'Code' : 'Prose',
        detail: `${b.content.length} chars`,
      })),
      placeholder: 'Select a prose or code block...',
    });
    if (!pickedBlock) return;
    const target = blocks.find((b) => b.id === pickedBlock.id);
    if (!target) return;
    const action = await openModalPicker({
      title: `Block Action — ${target.label.slice(0, 48)}`,
      items: [
        { id: 'copy', label: 'Copy block to clipboard', category: 'Action' },
        { id: 'save', label: `Save block to file (.${target.ext})`, category: 'Action' },
        { id: 'bookmark', label: 'Bookmark & save block', category: 'Action' },
      ],
    });
    if (!action) return;
    if (action.id === 'copy') {
      const outcome = await copyToClipboard(target.content, { writeTerminal: writeStdout, cwd });
      setTransientStatus(formatCopyReceipt(outcome, `${target.kind} block (${target.content.length} chars)`));
    } else if (action.id === 'save') {
      const outPath = bookmarks.saveToFile(target.content, target.ext);
      setTransientStatus(`Saved ${target.kind} block to ${outPath}`);
    } else if (action.id === 'bookmark') {
      const res = bookmarks.toggle(target.id, target.label);
      if (res.bookmarked) bookmarks.saveToFile(target.content, target.ext, target.id);
      setTransientStatus(res.bookmarked ? `Bookmarked & saved "${target.id}"` : `Removed bookmark "${target.id}"`);
    }
  };

  const openCommandPalette = async (): Promise<void> => {
    const modalCoveredCommands = new Set([
      'settings', 'autonomy', 'model', 'models', 'providers', 'driver', 'drivers', 'mode', 'effort',
      'permissions', 'rules', 'exposure',
      'diff', 'changes', 'context', 'bookmarks', 'mcp', 'sessions', 'theme', 'themes',
      'modules', 'setup', 'onboarding', 'help', 'menu', 'palette',
    ]);
    const items: PickerItem[] = [
      { id: '__modal:settings', label: 'Settings (/settings)', category: 'Modal', detail: 'Autonomy, model, driver, theme, compaction, telemetry, modules' },
      { id: '__modal:autonomy', label: 'Autonomy Slider (/autonomy)', category: 'Modal', detail: AUTONOMY_LEVELS.join(' · ') },
      { id: '__modal:model', label: 'Model Workspace (/model)', category: 'Modal', detail: 'Live models.dev & provider catalog with context windows and pricing' },
      { id: '__modal:providers', label: 'Providers & Auth (/providers)', category: 'Modal', detail: 'Configure API keys, OAuth sign-in, and refresh live models across 50+ providers' },
      { id: '__modal:driver', label: 'Drivers & Harnesses (/drivers)', category: 'Modal', detail: 'GoodVibes Native, Claude Code, Codex, OpenCode, Muse, ACP' },
      { id: '__modal:permissions', label: 'Permissions & Safety (/permissions)', category: 'Modal', detail: 'Remembered rules, hard-deny never-run patterns, and session exposure' },
      { id: '__modal:mode', label: 'Switch Permission Mode (/mode)', category: 'Modal', detail: PERMISSION_MODES.join(' · ') },
      { id: '__modal:effort', label: 'Set Reasoning Effort (/effort)', category: 'Modal', detail: REASONING_EFFORTS.join(' · ') },
      { id: '__modal:context', label: 'Context Inspector (/context)', category: 'Modal', detail: 'Inspect token budget, breakdown, and active messages' },
      { id: '__modal:compaction', label: 'Compaction Preview & History', category: 'Modal', detail: 'Inspect context compaction eligibility and snapshots' },
      { id: '__modal:diff', label: 'Changes & Diff Review (/diff)', category: 'Modal', detail: 'Working tree diff, semantic symbols, and review comments' },
      { id: '__modal:blocks', label: 'Transcript Block Actions (Copy/Save/Bookmark)', category: 'Modal', detail: 'Copy, save, or bookmark any assistant reply or code block' },
      { id: '__modal:bookmarks', label: 'Bookmarks & Saved Blocks (/bookmarks)', category: 'Modal', detail: 'Search and manage saved transcript excerpts' },
      { id: '__modal:mcp', label: 'MCP Workspace (/mcp)', category: 'Modal', detail: 'Configured MCP servers, tools, OAuth, and health' },
      { id: '__modal:sessions', label: 'Switch Session (/sessions)', category: 'Modal', detail: 'Resume or switch active chat' },
      { id: '__modal:theme', label: 'Choose Terminal Theme (/theme)', category: 'Modal', detail: 'Auto, 14 bundled, and custom themes with live preview' },
      { id: '__modal:modules', label: 'Toggle Opt-In Modules (/modules)', category: 'Modal', detail: 'Enable or disable live modules' },
      { id: '__modal:fleet', label: 'Toggle Fleet & Autonomy Cockpit', category: 'Modal', detail: 'Active subagents, harnesses, approvals' },
      { id: '__modal:setup', label: 'Onboarding Wizard (/setup)', category: 'Modal', detail: 'Configure providers, harness, autonomy, and theme' },
      { id: '__modal:shortcuts', label: 'Keyboard Shortcuts (/help)', category: 'Help', detail: 'View navigation, Work Tree, and Emacs Kill Ring keys' },
      ...commands
        .filter((c) => !modalCoveredCommands.has(c.name))
        .map((c) => ({
          id: `cmd:${c.name}`,
          label: `/${c.name}`,
          category: c.category,
          detail: c.summary,
        })),
    ];

    const picked = await openModalPicker({
      title: 'Command Palette',
      items,
      placeholder: 'Search actions, modals, or /commands...',
    });
    if (!picked) return;

    if (picked.id === '__modal:shortcuts') { openShortcutsModal(); return; }
    if (picked.id === '__modal:settings') { await openWorkspaceModal('settings'); return; }
    if (picked.id === '__modal:autonomy') { await openWorkspaceModal('autonomy'); return; }
    if (picked.id === '__modal:theme') { await openWorkspaceModal('theme'); return; }
    if (picked.id === '__modal:sessions') { await openWorkspaceModal('sessions'); return; }
    if (picked.id === '__modal:modules') { await openWorkspaceModal('modules'); return; }
    if (picked.id === '__modal:context') { await openWorkspaceModal('context'); return; }
    if (picked.id === '__modal:compaction') { await openWorkspaceModal('compaction'); return; }
    if (picked.id === '__modal:bookmarks') { await openWorkspaceModal('bookmarks'); return; }
    if (picked.id === '__modal:mcp') { await openWorkspaceModal('mcp'); return; }
    if (picked.id === '__modal:setup') { await openWorkspaceModal('setup'); return; }
    if (picked.id === '__modal:model') { await openWorkspaceModal('model'); return; }
    if (picked.id === '__modal:providers') { await openWorkspaceModal('providers'); return; }
    if (picked.id === '__modal:permissions') { await openWorkspaceModal('permissions'); return; }
    if (picked.id === '__modal:diff') { await openWorkspaceModal('changes'); return; }
    if (picked.id === '__modal:blocks') { await openBlockActionsModal(); return; }

    if (picked.id === '__modal:driver') {
      await openWorkspaceModal('drivers');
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
        const mappedAutonomy = permissionModeToAutonomyLevel(nextMode);
        explicitAutonomyOverride = mappedAutonomy;
        deps.onAutonomyLevelChanged?.(mappedAutonomy);
        if (activeModeOverride !== undefined) {
          activeModeOverride = nextMode;
          deps.onModeOverrideChanged?.(nextMode);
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
    if (picked.id === '__modal:fleet') {
      fleetPaneOpen = !fleetPaneOpen;
      renderNow();
      return;
    }
    if (picked.id.startsWith('cmd:')) {
      const cmdName = picked.id.slice(4);
      if (PARAMETERIZED_SLASH_COMMANDS.has(cmdName)) {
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
      composer.setValue(stripAllAnsi(picked.label));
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
      composer.setValue(stripAllAnsi(edited.text));
      setTransientStatus('Loaded edited prompt from $EDITOR');
    } else if (edited.error) {
      setTransientStatus(edited.error);
    }
    compositor.invalidate();
    renderNow();
  };

  const submitPromptText = (rawText: string): void => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      renderNow();
      return;
    }
    if (isVimQuitShortcut(trimmed)) {
      const targetLine = trimmed === ':wq' ? ':wq' : '/quit';
      lineChain = lineChain
        .then(() => deps.executeLine(targetLine, ioHooks))
        .catch((err) => {
          if (trimmed === ':wq') {
            appendTextToTranscript(`[wq] Commit failed: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}`, true);
            renderNow();
          } else {
            ioHooks.exitTui();
          }
        });
      return;
    }
    const cleanHist = redactCommandLineForHistory(trimmed, slashMap);
    liveHistory.unshift(cleanHist);
    if (liveHistory.length > 500) liveHistory.length = 500;
    composer.setHistory(liveHistory);
    compositor.scrollToBottom();
    if (!trimmed.startsWith('/') && !trimmed.startsWith('!')) {
      const theme = getTheme();
      const cardLines = renderUserMessageCard(trimmed, getSize().cols, theme, deps.noColor);
      for (const l of cardLines) appendTextToTranscript(l);
    }
    renderNow();
    lineChain = lineChain
      .then(() => deps.executeLine(trimmed, ioHooks))
      .catch((err) => {
        appendTextToTranscript(`Error: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}`, true);
        renderNow();
      });
  };

  const submitComposer = (): void => {
    const expanded = composer.getExpandedText();
    composer.clear();
    submitPromptText(expanded);
  };

  const resolvingApprovalIds = new Set<string>();

  const copyActiveSelection = (): boolean => {
    const frame = compositor.getLastFrame();
    if (!frame || !selection.hasSelection()) return false;
    const text = selection.getSelectedText(frame.historyLines);
    if (!text) return false;
    void copyToClipboard(text, { writeTerminal: writeStdout, cwd })
      .then((outcome) => {
        setTransientStatus(formatCopyReceipt(outcome, `${text.length} chars`));
      })
      .catch(() => {
        setTransientStatus(`Clipboard copy failed for ${text.length} chars`);
      });
    return true;
  };

  const handleTerminalEvent = (ev: TerminalEvent): void => {
    if (closed) return;

    if (ev.kind === 'mouse_wheel') {
      if (!modal) {
        compositor.scrollBy(ev.direction === 'up' ? 3 : -3);
        renderNow();
        return;
      }
      const up = ev.direction === 'up';
      if (activeWorkspaceModal) {
        handleWorkspaceModalKey(
          { kind: 'key', name: up ? 'up' : 'down' },
          up ? 'move-up' : 'move-down',
        );
      } else if (modal.kind === 'picker') {
        const filtered = filterPickerItems(modal.items, modal.query);
        if (filtered.length > 0) {
          const nextIdx = up
            ? Math.max(0, modal.selectedIndex - 1)
            : Math.min(filtered.length - 1, modal.selectedIndex + 1);
          modal = { ...modal, selectedIndex: nextIdx };
          renderNow();
        }
      }
      return;
    }

    if (ev.kind === 'mouse_down' || ev.kind === 'mouse_drag' || ev.kind === 'mouse_up') {
      const frame = compositor.getLastFrame();
      if (!frame) return;

      // Handle clicks inside ALL active modals (`esc`, topics, settings rows, tabs, list rows, form fields)
      if (modal) {
        if (ev.kind === 'mouse_down' && ev.button === 0 && frame.modalHitTargets) {
          const hit = frame.modalHitTargets.find((h) =>
            ev.col >= h.x && ev.col < h.x + h.width && ev.row >= h.y && ev.row < h.y + h.height,
          );
          if (hit) {
            if (hit.id === 'escape') {
              if (activeWorkspaceModal?.kind === 'theme') {
                ioHooks.setThemeId(activeWorkspaceModal.originalThemeId);
              }
              closeModal(null);
            } else if (hit.id.startsWith('picker:') && modal.kind === 'picker') {
              const idx = Number.parseInt(hit.id.slice('picker:'.length), 10);
              const filtered = filterPickerItems(modal.items, modal.query);
              if (Number.isFinite(idx) && filtered[idx]) {
                closeModal(filtered[idx]!);
              }
            } else if (activeWorkspaceModal?.kind === 'settings') {
              if (hit.id.startsWith('topic:')) {
                const idx = Number.parseInt(hit.id.slice('topic:'.length), 10);
                if (Number.isFinite(idx) && idx >= 0) {
                  activeWorkspaceModal.topicIndex = idx;
                  activeWorkspaceModal.selectedIndex = 0;
                  activeWorkspaceModal.focusRegion = 'rows';
                  activeWorkspaceModal.statusNotice = undefined;
                  activeWorkspaceModal.pendingYoloConfirm = false;
                  renderNow();
                }
              } else if (hit.id.startsWith('setting:')) {
                const entryId = hit.id.slice('setting:'.length);
                const searching = activeWorkspaceModal.query.trim().length > 0;
                const presentTopics = getSettingsTopics(activeWorkspaceModal.entries);
                const activeTopic = presentTopics[Math.max(0, Math.min(presentTopics.length - 1, activeWorkspaceModal.topicIndex))];
                const filtered = filterSettingsEntries(activeWorkspaceModal.entries, activeWorkspaceModal.query, searching ? undefined : activeTopic);
                const rowIdx = filtered.findIndex((e) => e.id === entryId);
                if (rowIdx >= 0 && filtered[rowIdx]) {
                  activeWorkspaceModal.selectedIndex = rowIdx;
                  activeWorkspaceModal.focusRegion = 'rows';
                  activateSettingsEntry(activeWorkspaceModal, filtered[rowIdx]!, 1);
                }
              }
            } else if (hit.id.startsWith('autonomy:') && activeWorkspaceModal?.kind === 'autonomy') {
              const idx = Number.parseInt(hit.id.slice('autonomy:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0 && idx < AUTONOMY_LEVELS.length) {
                if (activeWorkspaceModal.selectedIndex === idx) {
                  const nextLvl = AUTONOMY_LEVELS[idx]!;
                  if (nextLvl === 'yolo' && !activeWorkspaceModal.confirmingYolo) {
                    activeWorkspaceModal.confirmingYolo = true;
                    syncSpinner();
                    renderNow();
                  } else {
                    closeModal(null);
                    void applyAutonomyLevel(nextLvl).catch((err) => setTransientStatus(err instanceof Error ? err.message : String(err)));
                  }
                } else {
                  activeWorkspaceModal.selectedIndex = idx;
                  activeWorkspaceModal.confirmingYolo = false;
                  syncSpinner();
                  renderNow();
                }
              }
            } else if (hit.id.startsWith('theme:') && activeWorkspaceModal?.kind === 'theme') {
              const idx = Number.parseInt(hit.id.slice('theme:'.length), 10);
              const target = Number.isFinite(idx) ? activeWorkspaceModal.themes[idx] : undefined;
              if (target) {
                if (activeWorkspaceModal.selectedIndex === idx) {
                  closeModal(null);
                  ioHooks.setThemeId(target.id);
                  void client.call('settings.set', { key: 'display.theme', value: target.id }).catch(() => {});
                  setTransientStatus(`Theme set to "${target.name}"`);
                } else {
                  activeWorkspaceModal.selectedIndex = idx;
                  ioHooks.setThemeId(target.id);
                  renderNow();
                }
              }
            } else if (hit.id.startsWith('session:') && activeWorkspaceModal?.kind === 'sessions') {
              const idx = Number.parseInt(hit.id.slice('session:'.length), 10);
              const filtered = filterSessionModalEntries(activeWorkspaceModal.sessions, activeWorkspaceModal.query);
              const target = Number.isFinite(idx) ? filtered[idx] : undefined;
              if (target) {
                if (activeWorkspaceModal.selectedIndex === idx) {
                  closeModal(null);
                  void client.loadSessionDetail(target.id).then(() => {
                    activeModeOverride = undefined;
                    ioHooks.setSessionId(target.id);
                    setTransientStatus(`Switched to "${target.title}"`);
                  }).catch((err) => setTransientStatus(`Switch session error: ${err instanceof Error ? err.message : String(err)}`));
                } else {
                  activeWorkspaceModal.selectedIndex = idx;
                  renderNow();
                }
              }
            } else if (hit.id.startsWith('module:') && activeWorkspaceModal?.kind === 'modules') {
              const idx = Number.parseInt(hit.id.slice('module:'.length), 10);
              const filtered = filterModuleModalEntries(activeWorkspaceModal.modules, activeWorkspaceModal.query);
              const target = Number.isFinite(idx) ? filtered[idx] : undefined;
              if (target) {
                activeWorkspaceModal.selectedIndex = idx;
                toggleModuleEntry(activeWorkspaceModal, target);
              }
            } else if (activeWorkspaceModal?.kind === 'model') {
              if (hit.id === 'tab:back') {
                activeWorkspaceModal.selectedProvider = null;
                activeWorkspaceModal.query = '';
                activeWorkspaceModal.selectedIndex = 0;
                renderNow();
              } else if (hit.id.startsWith('tab:cat:')) {
                const cat = hit.id.slice('tab:cat:'.length) as ModelCategoryFilter;
                if (['all', 'free', 'paid', 'subscription'].includes(cat)) {
                  activeWorkspaceModal.categoryFilter = cat;
                  activeWorkspaceModal.selectedIndex = 0;
                  renderNow();
                }
              } else if (hit.id === 'tab:avail') {
                activeWorkspaceModal.availableOnly = !activeWorkspaceModal.availableOnly;
                activeWorkspaceModal.selectedIndex = 0;
                renderNow();
              } else if (hit.id === 'tab:group') {
                const order: readonly ModelGroupBy[] = ['provider', 'family', 'pricingTier', 'qualityTier'];
                activeWorkspaceModal.groupBy = order[(order.indexOf(activeWorkspaceModal.groupBy) + 1) % order.length]!;
                activeWorkspaceModal.selectedIndex = 0;
                renderNow();
              } else if (hit.id === 'tab:refresh') {
                triggerModelWorkspaceRefresh(activeWorkspaceModal, true);
              } else if (hit.id.startsWith('model:')) {
                const idx = Number.parseInt(hit.id.slice('model:'.length), 10);
                const flat = resolveModelWorkspaceView(activeWorkspaceModal).flat;
                const target = Number.isFinite(idx) ? flat[idx] : undefined;
                if (target) {
                  if (activeWorkspaceModal.selectedIndex === idx) {
                    if (target.kind === 'provider') {
                      activeWorkspaceModal.selectedProvider = target.provider.id;
                      activeWorkspaceModal.query = '';
                      activeWorkspaceModal.selectedIndex = 0;
                      renderNow();
                    } else {
                      closeModal(null);
                      void client.call('session.update', { sessionId: activeSessionId, model: target.model.id })
                        .then(() => {
                          void client.call('settings.set', { key: 'model.default', value: target.model.id }).catch(() => {});
                          setTransientStatus(`Model set to "${target.model.id}"`);
                        })
                        .catch((err) => setTransientStatus(`Model error: ${err instanceof Error ? err.message : String(err)}`));
                    }
                  } else {
                    activeWorkspaceModal.selectedIndex = idx;
                    renderNow();
                  }
                }
              }
            } else if (activeWorkspaceModal?.kind === 'changes') {
              if (activeWorkspaceModal.commentMode || activeWorkspaceModal.commitMode) {
                return;
              }
              if (hit.id.startsWith('tab:')) {
                const scope = hit.id.slice('tab:'.length) as ChangesViewScope;
                if (['working', 'staged', 'head', 'session'].includes(scope)) {
                  switchChangesScope(activeWorkspaceModal, scope);
                }
              } else if (hit.id.startsWith('file:')) {
                const idx = Number.parseInt(hit.id.slice('file:'.length), 10);
                if (Number.isFinite(idx) && idx >= 0 && idx < activeWorkspaceModal.files.length) {
                  activeWorkspaceModal.selectedIndex = idx;
                  activeWorkspaceModal.diffScrollOffset = 0;
                  renderNow();
                }
              }
            } else if (hit.id.startsWith('bookmark:') && activeWorkspaceModal?.kind === 'bookmarks') {
              const idx = Number.parseInt(hit.id.slice('bookmark:'.length), 10);
              const filtered = filterBookmarks(bookmarks.list(), activeWorkspaceModal.query);
              if (Number.isFinite(idx) && filtered[idx]) {
                if (activeWorkspaceModal.selectedIndex === idx) {
                  handleWorkspaceModalKey({ kind: 'key', name: 'return' }, 'choose');
                } else {
                  activeWorkspaceModal.selectedIndex = idx;
                  renderNow();
                }
              }
            } else if (activeWorkspaceModal?.kind === 'mcp') {
              if (hit.id.startsWith('mcp:')) {
                const idx = Number.parseInt(hit.id.slice('mcp:'.length), 10);
                if (Number.isFinite(idx) && idx >= 0) {
                  activeWorkspaceModal.selectedIndex = idx;
                  renderNow();
                }
              } else if (hit.id.startsWith('mcp-field:') && activeWorkspaceModal.mode === 'form') {
                const idx = Number.parseInt(hit.id.slice('mcp-field:'.length), 10);
                if (idx === 0 || idx === 1 || idx === 2 || idx === 3) {
                  activeWorkspaceModal.formField = idx;
                  renderNow();
                }
              }
            } else if (hit.id.startsWith('compaction:') && activeWorkspaceModal?.kind === 'compaction') {
              const idx = Number.parseInt(hit.id.slice('compaction:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0 && idx < activeWorkspaceModal.entries.length) {
                activeWorkspaceModal.selectedIndex = idx;
                renderNow();
              }
            } else if (activeWorkspaceModal?.kind === 'providers') {
              if (hit.id.startsWith('tab:pfilt:')) {
                const f = hit.id.slice('tab:pfilt:'.length) as ProviderFilterTab;
                if (['all', 'subscriptions', 'configured', 'unconfigured'].includes(f)) {
                  activeWorkspaceModal.filter = f;
                  activeWorkspaceModal.selectedIndex = 0;
                  renderNow();
                }
              } else if (hit.id === 'tab:prefresh') {
                handleWorkspaceModalKey({ kind: 'key', name: 'r', ctrl: true }, null);
              } else if (hit.id.startsWith('prov:')) {
                const idx = Number.parseInt(hit.id.slice('prov:'.length), 10);
                if (Number.isFinite(idx) && idx >= 0) {
                  if (activeWorkspaceModal.selectedIndex === idx) {
                    handleWorkspaceModalKey({ kind: 'key', name: 'return' }, 'choose');
                  } else {
                    activeWorkspaceModal.selectedIndex = idx;
                    renderNow();
                  }
                }
              }
            } else if (activeWorkspaceModal?.kind === 'drivers') {
              if (hit.id.startsWith('drv:')) {
                const idx = Number.parseInt(hit.id.slice('drv:'.length), 10);
                if (Number.isFinite(idx) && idx >= 0 && idx < activeWorkspaceModal.drivers.length) {
                  if (activeWorkspaceModal.selectedIndex === idx) {
                    handleWorkspaceModalKey({ kind: 'key', name: 'return' }, 'choose');
                  } else {
                    activeWorkspaceModal.selectedIndex = idx;
                    renderNow();
                  }
                }
              }
            } else if (activeWorkspaceModal?.kind === 'permissions') {
              if (hit.id.startsWith('tab:ptab:')) {
                const t = hit.id.slice('tab:ptab:'.length) as PermissionsTab;
                if (['rules', 'never-run', 'exposure'].includes(t)) {
                  activeWorkspaceModal.tab = t;
                  activeWorkspaceModal.selectedIndex = 0;
                  renderNow();
                }
              } else if (hit.id.startsWith('perm:')) {
                const idx = Number.parseInt(hit.id.slice('perm:'.length), 10);
                if (Number.isFinite(idx) && idx >= 0) {
                  activeWorkspaceModal.selectedIndex = idx;
                  renderNow();
                }
              }
            } else if (activeWorkspaceModal?.kind === 'inspector') {
              if (hit.id.startsWith('insp:')) {
                const idx = Number.parseInt(hit.id.slice('insp:'.length), 10);
                if (Number.isFinite(idx) && idx >= 0) {
                  if (activeWorkspaceModal.selectedIndex === idx) {
                    handleWorkspaceModalKey({ kind: 'key', name: 'return' }, 'choose');
                  } else {
                    activeWorkspaceModal.selectedIndex = idx;
                    renderNow();
                  }
                }
              }
            } else if (activeWorkspaceModal?.kind === 'setup') {
              if (hit.id.startsWith('setup-topic:')) {
                const idx = Number.parseInt(hit.id.slice('setup-topic:'.length), 10);
                if (Number.isFinite(idx) && idx >= 0 && idx < ONBOARDING_TOPICS.length) {
                  activeWorkspaceModal.topicIndex = idx;
                  activeWorkspaceModal.selectedIndex = 0;
                  renderNow();
                }
              } else if (hit.id.startsWith('setup-field:')) {
                const idx = Number.parseInt(hit.id.slice('setup-field:'.length), 10);
                if (Number.isFinite(idx) && idx >= 0) {
                  if (activeWorkspaceModal.selectedIndex === idx) {
                    handleWorkspaceModalKey({ kind: 'key', name: 'return' }, 'choose');
                  } else {
                    activeWorkspaceModal.selectedIndex = idx;
                    renderNow();
                  }
                }
              }
            }
          }
        }
        return;
      }

      // Handle clicks on floating composer popup rows (`popup:<idx>`) & inline approval buttons (`approval:y|a|w|n`)
      if (ev.kind === 'mouse_down' && ev.button === 0 && frame.modalHitTargets && frame.modalHitTargets.length > 0) {
        const hit = frame.modalHitTargets.find((h) =>
          ev.col >= h.x && ev.col < h.x + h.width && ev.row >= h.y && ev.row < h.y + h.height,
        );
        if (hit?.id.startsWith('popup:')) {
          const idx = Number.parseInt(hit.id.slice('popup:'.length), 10);
          const activeSlash = getActiveSlashCompletions();
          const sel = Number.isFinite(idx) ? activeSlash?.items[idx] : undefined;
          if (sel) {
            if (sel.command.startsWith('@')) {
              const curText = composer.getDisplayText();
              composer.setValue(curText.replace(/@[A-Za-z0-9._/-]*$/, `${sel.command} `));
              renderNow();
            } else if (PARAMETERIZED_SLASH_COMMANDS.has(sel.command)) {
              composer.setValue(`/${sel.command} `);
              renderNow();
            } else {
              composer.clear();
              submitPromptText(`/${sel.command}`);
            }
          }
          return;
        }
        if (hit?.id.startsWith('approval:')) {
          const key = hit.id.slice('approval:'.length);
          const pendingApproval = client.getState().approvals.find(
            (a) => a.sessionId === activeSessionId && !resolvingApprovalIds.has(a.id),
          );
          if (pendingApproval && ['y', 'a', 'w', 'n'].includes(key)) {
            resolvingApprovalIds.add(pendingApproval.id);
            void client.call('approval.resolve', {
              approvalId: pendingApproval.id,
              approved: key !== 'n',
              scope: key === 'a' ? 'session' : key === 'w' ? 'workspace' : 'once',
            }).then(() => {
              setTransientStatus(`Approval ${key === 'n' ? 'denied' : 'approved'}`);
            }).catch((err) => {
              setTransientStatus(`Approval error: ${err instanceof Error ? err.message : String(err)}`);
            }).finally(() => {
              resolvingApprovalIds.delete(pendingApproval.id);
            });
          }
          return;
        }
      }

      // Handle clickable status bar regions (`main:footer-targets.ts`)
      if (ev.kind === 'mouse_down' && ev.button === 0 && frame.footerTargets) {
        const fHit = frame.footerTargets.find((t) =>
          ev.row === t.row && ev.col >= t.startCol && ev.col <= t.endCol,
        );
        if (fHit) {
          if (fHit.id === 'autonomy') void openWorkspaceModal('autonomy');
          else if (fHit.id === 'changes') void openWorkspaceModal('changes');
          else if (fHit.id === 'context') void openWorkspaceModal('context');
          else if (fHit.id === 'model') void openWorkspaceModal('model');
          else if (fHit.id === 'palette') void openCommandPalette();
          else if (fHit.id === 'fleet') { fleetPaneOpen = !fleetPaneOpen; renderNow(); }
          return;
        }
      }

      if (frame.historyLines.length === 0) return;
      const rawVpRow = ev.row - frame.transcriptStartRow;
      const outsideViewport = rawVpRow < 0 || rawVpRow >= frame.transcriptHeight;
      if (ev.kind === 'mouse_down' && outsideViewport) {
        return;
      }
      if ((ev.kind === 'mouse_drag' || ev.kind === 'mouse_up') && !selection.isDragging() && outsideViewport) {
        return;
      }
      const vpRow = Math.max(0, Math.min(Math.max(0, frame.transcriptHeight - 1), rawVpRow));
      const clampedCol = Math.max(0, Math.min(frame.cols, ev.col));
      const histRow = SelectionManager.viewportRowToHistoryRow(
        vpRow,
        frame.scrollTop,
        frame.transcriptHeight,
        frame.historyLines.length,
        'bottom',
      );
      if (ev.kind === 'mouse_down' && ev.button === 0) {
        kbSelCursor = null;
        selection.startDrag(clampedCol, histRow);
        renderNow();
      } else if (ev.kind === 'mouse_drag' && ev.button === 0) {
        selection.updateDrag(clampedCol, histRow);
        renderNow();
      } else if (ev.kind === 'mouse_up' && (ev.button === 0 || selection.isDragging())) {
        selection.endDrag(clampedCol, histRow);
        copyActiveSelection();
        renderNow();
      }
      return;
    }

    if (ev.kind === 'paste') {
      selection.clear();
      kbSelCursor = null;
      const singleLinePaste = stripAllAnsi(ev.text).replace(/[\r\n]+/g, ' ');
      if (activeWorkspaceModal) {
        const wm = activeWorkspaceModal;
        if (wm.kind === 'changes') {
          if (wm.commentMode) {
            wm.commentDraft += singleLinePaste;
            renderNow();
          } else if (wm.commitMode) {
            wm.commitDraft += singleLinePaste;
            renderNow();
          }
        } else if (wm.kind === 'bookmarks') {
          wm.query += singleLinePaste;
          wm.selectedIndex = 0;
          renderNow();
        } else if (wm.kind === 'mcp') {
          if (wm.mode === 'form') {
            if (wm.formField === 0) {
              wm.form.name += singleLinePaste;
              renderNow();
            } else if (wm.formField === 3) {
              wm.form.target += singleLinePaste;
              renderNow();
            }
          } else if (!wm.confirmRemoveId) {
            wm.query += singleLinePaste;
            wm.selectedIndex = 0;
            renderNow();
          }
        } else if (wm.kind === 'model') {
          wm.query += singleLinePaste;
          wm.selectedIndex = 0;
          renderNow();
        } else if (wm.kind === 'providers') {
          if (wm.mode === 'set-key') {
            wm.keyDraft += singleLinePaste;
          } else if (wm.mode === 'oauth-pending') {
            wm.codeDraft += singleLinePaste;
          } else if (wm.mode === 'browse') {
            wm.query += singleLinePaste;
            wm.selectedIndex = 0;
          }
          renderNow();
        } else if (wm.kind === 'permissions') {
          if (wm.addingNeverRun) {
            wm.neverRunDraft += singleLinePaste;
            renderNow();
          }
        } else if (wm.kind === 'inspector') {
          wm.query += singleLinePaste;
          wm.selectedIndex = 0;
          renderNow();
        } else if (wm.kind === 'settings' || wm.kind === 'sessions' || wm.kind === 'modules') {
          wm.query += singleLinePaste;
          wm.selectedIndex = 0;
          renderNow();
        } else if (wm.kind === 'setup') {
          const topic = ONBOARDING_TOPICS[wm.topicIndex] ?? 'model';
          const fields = wm.fieldsByTopic[topic] ?? [];
          const f = fields[wm.selectedIndex];
          if (f && typeof f.value === 'string' && (f.kind === 'text' || f.kind === 'masked' || f.kind === 'modelPicker')) {
            fields[wm.selectedIndex] = { ...f, value: f.value + singleLinePaste, dirty: true, validationError: undefined };
            renderNow();
          }
        }
        return;
      }
      if (modal?.kind === 'picker') {
        modal = { ...modal, query: modal.query + singleLinePaste, selectedIndex: 0 };
        renderNow();
        return;
      }
      if (modal) return;
      if (search.active) {
        search = { ...search, query: search.query + singleLinePaste, matchIndex: 0 };
        renderNow();
        return;
      }
      composer.insertPaste(stripAllAnsi(ev.text));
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
      if (nav === 'move-up' || (ev.ctrl && ev.name === 'p') || ev.name === 'pageup' || ev.name === 'home') {
        const nextIdx = filtered.length === 0
          ? 0
          : ev.name === 'home'
            ? 0
            : ev.name === 'pageup'
              ? Math.max(0, modal.selectedIndex - 5)
              : (modal.selectedIndex - 1 + filtered.length) % filtered.length;
        modal = { ...modal, selectedIndex: nextIdx };
        renderNow();
      } else if (nav === 'move-down' || (ev.ctrl && ev.name === 'n') || ev.name === 'pagedown' || ev.name === 'end') {
        const nextIdx = filtered.length === 0
          ? 0
          : ev.name === 'end'
            ? filtered.length - 1
            : ev.name === 'pagedown'
              ? Math.min(filtered.length - 1, modal.selectedIndex + 5)
              : (modal.selectedIndex + 1) % filtered.length;
        modal = { ...modal, selectedIndex: nextIdx };
        renderNow();
      } else if (ev.name === 'tab') {
        const picked = filtered[modal.selectedIndex];
        if (picked) {
          const slashMatch = /\(\/([a-z0-9-]+)\)$/.exec(picked.label);
          const fillText = picked.id.startsWith('cmd:')
            ? `/${picked.id.slice(4)} `
            : slashMatch
              ? `/${slashMatch[1]} `
              : picked.label.startsWith('/')
                ? `${picked.label} `
                : null;
          if (fillText) {
            closeModal(null);
            composer.setValue(fillText);
            renderNow();
          }
        }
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

    // Keyboard text selection (`Shift+Arrows`) when composer is empty — anchor inside visible viewport
    if (ev.shift && !ev.ctrl && !ev.alt && composer.isEmpty() && ['up', 'down', 'left', 'right'].includes(ev.name)) {
      const frame = compositor.getLastFrame();
      if (frame && frame.historyLines.length > 0) {
        const visibleBottom = Math.max(
          0,
          Math.min(frame.historyLines.length - 1, frame.scrollTop + Math.max(0, frame.transcriptHeight - 1)),
        );
        const cur = kbSelCursor ?? { row: visibleBottom, col: 0 };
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
      keybindings.cancelLeader();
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
      renderNow();
      if (ev.name === 'escape') {
        return;
      }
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
    const wasLeaderPending = keybindings.isLeaderPending();
    const resolvedAction = keybindings.resolve(keyInput, ['global', 'composer']);
    if (resolvedAction === 'leader') {
      setTransientStatus('Leader (Ctrl+G) — e:$EDITOR · m:Models · d:Diff · c:Context · b:Bookmarks · p:MCP · s:Setup');
      return;
    }
    // If leader chord was active and the follow-up key was unbound, consume/cancel instead of leaking into composer!
    if (wasLeaderPending && resolvedAction === null) {
      setTransientStatus(`Cancelled Ctrl+G chord (unbound key "${ev.name}")`);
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
    if (resolvedAction === 'blocks.actions' && composer.isEmpty()) {
      void openBlockActionsModal();
      return;
    }
    if (resolvedAction === 'mode.cycle') {
      const curLevel = getCurrentAutonomyLevel();
      const curIdx = AUTONOMY_LEVELS.indexOf(curLevel);
      const nextLevel = AUTONOMY_LEVELS[(curIdx + 1) % AUTONOMY_LEVELS.length]!;
      if (nextLevel === 'yolo' && Date.now() > pendingYoloConfirmUntil) {
        pendingYoloConfirmUntil = Date.now() + 5_000;
        setTransientStatus('Press Shift+Tab again within 5s to confirm YOLO! autonomy', 5_000);
        return;
      }
      pendingYoloConfirmUntil = 0;
      void applyAutonomyLevel(nextLevel).catch((err) => setTransientStatus(err instanceof Error ? err.message : String(err)));
      return;
    }

    // 4. Live Work Tree keyboard focus (`Alt+Up` or rebound `work-tree.focus`)
    if (workTreeFocus.isFocused()) {
      const blocks = cachedWorkTree.blocks;
      const wtAction = workTreeFocus.handleKey(keyInput, blocks);
      if (wtAction.bookmarkBlock) {
        const blk = wtAction.bookmarkBlock;
        const res = bookmarks.toggle(blk.id, blk.rawContent.split('\n')[0] ?? blk.id);
        if (res.bookmarked) bookmarks.saveToFile(blk.rawContent, 'txt', blk.id);
        setTransientStatus(res.bookmarked ? `Bookmarked "${blk.id}"` : `Removed bookmark "${blk.id}"`);
        renderNow();
        return;
      }
      if (wtAction.saveBlock) {
        const blk = wtAction.saveBlock;
        const outPath = bookmarks.saveToFile(blk.rawContent, 'txt');
        setTransientStatus(`Saved block "${blk.id}" to ${outPath}`);
        renderNow();
        return;
      }
      if (wtAction.copyBlock) {
        const blk = wtAction.copyBlock;
        void copyToClipboard(blk.rawContent, { writeTerminal: writeStdout, cwd })
          .then((outcome) => setTransientStatus(formatCopyReceipt(outcome, `bead "${blk.id}"`)))
          .catch(() => setTransientStatus(`Clipboard copy failed for bead "${blk.id}"`));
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
        persistSessionFolds(activeSessionId);
        if (workTreeFocus.isFocused()) {
          setTransientStatus(`Work Tree: ${workTreeFocus.getFocusedId() ?? ''} — ↑/↓ nav · ←/→/Enter fold · y copy · s save · b bookmark · Esc exit`);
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
        setTransientStatus(`Work Tree focus (${workTreeFocus.getFocusedId() ?? ''}) — ↑/↓ nav · ←/→/Enter fold · y copy · s save · b bookmark · Esc exit`);
        renderNow();
        return;
      }
      compositor.scrollBy(Math.max(4, Math.floor(getSize().rows / 2)));
      renderNow();
      return;
    }

    // Rebindable Scrollback navigation
    if (resolvedAction === 'scroll.page-up') {
      compositor.scrollBy(Math.max(4, Math.floor(getSize().rows / 2)));
      renderNow();
      return;
    }
    if (resolvedAction === 'scroll.page-down') {
      compositor.scrollBy(-Math.max(4, Math.floor(getSize().rows / 2)));
      renderNow();
      return;
    }
    if ((ev.name === 'end' && composer.isEmpty()) || resolvedAction === 'scroll.bottom') {
      compositor.scrollToBottom();
      renderNow();
      return;
    }
    if (resolvedAction === 'scroll.top') {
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

    // Live floating slash-command autocomplete navigation (Up/Down/Tab/Enter)
    const activeSlash = getActiveSlashCompletions();
    if (activeSlash && activeSlash.items.length > 0) {
      if (ev.name === 'up') {
        slashCompletionIndex = (activeSlash.selectedIndex - 1 + activeSlash.items.length) % activeSlash.items.length;
        renderNow();
        return;
      }
      if (ev.name === 'down') {
        slashCompletionIndex = (activeSlash.selectedIndex + 1) % activeSlash.items.length;
        renderNow();
        return;
      }
      if (ev.name === 'tab') {
        const sel = activeSlash.items[activeSlash.selectedIndex];
        if (sel) {
          if (sel.command.startsWith('@')) {
            const curText = composer.getDisplayText();
            const replaced = curText.replace(/@[A-Za-z0-9._/-]*$/, `${sel.command} `);
            composer.setValue(replaced);
          } else {
            const suffix = PARAMETERIZED_SLASH_COMMANDS.has(sel.command) ? ' ' : '';
            composer.setValue(`/${sel.command}${suffix}`);
          }
          renderNow();
        }
        return;
      }
      if (ev.name === 'return' && !ev.shift && !ev.alt) {
        const typed = composer.getDisplayText().trim();
        const sel = activeSlash.items[activeSlash.selectedIndex];
        if (sel && sel.command.startsWith('@')) {
          const curText = composer.getDisplayText();
          const replaced = curText.replace(/@[A-Za-z0-9._/-]*$/, `${sel.command} `);
          composer.setValue(replaced);
          renderNow();
          return;
        }
        const exact = typed.length > 1 && slashMap.has(typed.slice(1).toLowerCase());
        if ((!exact || activeSlash.selectedIndex > 0) && sel) {
          if (PARAMETERIZED_SLASH_COMMANDS.has(sel.command)) {
            composer.setValue(`/${sel.command} `);
            renderNow();
            return;
          }
          composer.clear();
          submitPromptText(`/${sel.command}`);
          return;
        }
      }
    }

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
    if (resolvedAction === 'composer.line-start') { composer.moveLineStart(); renderNow(); return; }
    if (resolvedAction === 'composer.line-end') { composer.moveLineEnd(); renderNow(); return; }
    if (resolvedAction === 'composer.undo') { composer.undo(); renderNow(); return; }
    if (resolvedAction === 'composer.word-left') { composer.moveWordLeft(); renderNow(); return; }
    if (resolvedAction === 'composer.word-right') { composer.moveWordRight(); renderNow(); return; }
    if (ev.name === 'backspace') { composer.backspace(); renderNow(); return; }
    if (ev.name === 'delete') { composer.deleteForward(); renderNow(); return; }
    if (ev.name === 'left') { composer.moveLeft(); renderNow(); return; }
    if (ev.name === 'right') { composer.moveRight(); renderNow(); return; }
    if (ev.name === 'up') { composer.moveUpOrHistory(); renderNow(); return; }
    if (ev.name === 'down') { composer.moveDownOrHistory(); renderNow(); return; }
    if (ev.char && !ev.ctrl && !ev.alt) {
      composer.insert(ev.char);
      renderNow();
    }
  };

  // Subscribe to daemon stream events and update transcript + Work Tree live (deduplicated + subagent-routed)
  const unsubEvents = client.subscribeEvents((rawEnv: EventEnvelope) => {
    const env = deltaDedup.process(rawEnv);
    if (!env) return;

    if (env.event.type === 'settings.updated') {
      sawSettingsUpdate = true;
      if (activeModeOverride === undefined) {
        explicitAutonomyOverride = undefined;
        deps.onAutonomyLevelChanged?.(undefined);
      }
      refreshAutonomyFallback();
      renderNow();
      return;
    }

    if (env.event.type === 'session.created' && env.event.session.parentSessionId) {
      const parentId = env.event.session.parentSessionId;
      const isDirectChild = parentId === activeSessionId;
      const parentLaneInfo = !isDirectChild ? childSessionLanes.get(parentId) : undefined;
      if (isDirectChild || parentLaneInfo) {
        const childId = env.event.session.id;
        childSessionLanes.set(childId, { lane: childId, title: env.event.session.title });
        pushWorkTreeEvent({
          kind: 'spawn',
          id: `spawn:${childId}`,
          parent: parentLaneInfo ? parentLaneInfo.lane : 'spine',
          lane: childId,
          label: env.event.session.title,
          agentId: childId,
        });
        renderNow();
        return;
      }
    }

    // Route child subagent tool calls, results, and completion merges onto their spawned Work Tree lane
    const childLane = env.sessionId && env.sessionId !== activeSessionId ? childSessionLanes.get(env.sessionId) : undefined;
    if (childLane) {
      if (env.event.type === 'turn.tool_call') {
        const arg = env.event.tool.label !== env.event.tool.toolName ? env.event.tool.label : '';
        const beadIdx = pushWorkTreeEvent({
          kind: 'bead',
          id: `tool:${env.event.tool.callId}`,
          lane: childLane.lane,
          tool: env.event.tool.toolName,
          ...(arg ? { arg } : {}),
          status: 'running',
        });
        activeTools.set(env.event.tool.callId, {
          toolName: env.event.tool.toolName,
          arg,
          label: env.event.tool.label,
          lane: childLane.lane,
          startedAt: env.event.tool.startedAt,
          beadIndex: beadIdx,
        });
      } else if (env.event.type === 'turn.tool_result') {
        const prev = activeTools.get(env.event.callId);
        activeTools.delete(env.event.callId);
        const detailText = replaceInlineDataImages(env.event.detail ?? env.event.error ?? '', prev?.label ?? env.event.callId);
        const elapsedMs = prev ? Math.max(0, env.event.finishedAt - prev.startedAt) : undefined;
        const updatedBead: LaneEvent = {
          kind: 'bead',
          id: `tool:${env.event.callId}`,
          lane: prev?.lane ?? childLane.lane,
          tool: prev?.toolName ?? env.event.callId,
          ...(prev?.arg ? { arg: prev.arg } : {}),
          status: env.event.status === 'done' ? 'ok' : 'error',
          ...(elapsedMs !== undefined ? { elapsedMs } : {}),
          ...(detailText ? { bodyLines: detailText.split('\n').filter(Boolean).slice(0, 80) } : {}),
        };
        if (prev !== undefined && prev.beadIndex >= 0 && workTreeEvents[prev.beadIndex]?.id === updatedBead.id) {
          workTreeEvents[prev.beadIndex] = updatedBead;
        } else {
          pushWorkTreeEvent(updatedBead);
        }
      } else if (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled') {
        clearLaneTools(childLane.lane);
        pushWorkTreeEvent({
          kind: 'merge',
          id: `merge:${childLane.lane}:${++workTreeEventSeq}`,
          lane: childLane.lane,
          label: `${childLane.title} (${env.event.type === 'turn.completed' ? 'merged' : env.event.type.slice(5)})`,
        });
        childSessionLanes.delete(env.sessionId!);
      }
      syncSpinner();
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
    const formatTurnUsageLine = (u: { readonly inputTokens: number; readonly outputTokens: number; readonly costUsd?: number | undefined }): string =>
      ansiWrap(theme.muted, `[usage: ${u.inputTokens} in / ${u.outputTokens} out${u.costUsd !== undefined ? ` · $${u.costUsd.toFixed(4)}` : ''}]`);
    const flushPendingTurnUsage = (): void => {
      if (!pendingTurnUsage) return;
      const u = pendingTurnUsage;
      pendingTurnUsage = null;
      if (showUsage) {
        appendTextToTranscript(formatTurnUsageLine(u));
      }
    };
    if (env.event.type === 'turn.started') {
      clearLaneTools('spine');
      turnHadAnyStreamedDelta = false;
      turnActive = true;
      turnStartedAt = Date.now();
      activeToolThrobber = undefined;
      pendingTurnUsage = null;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      thinkingPartialLine = '';
      mdStream.reset();
    } else if (env.event.type === 'turn.thinking_delta') {
      turnActive = true;
      if (showThinking) {
        thinkingPartialLine += env.event.delta.replace(/\r\n?/g, '\n');
        const nl = thinkingPartialLine.lastIndexOf('\n');
        if (nl >= 0) {
          appendStyledLines(thinkingPartialLine.slice(0, nl), (line) => renderThinkingLine(line, theme, deps.noColor));
          thinkingPartialLine = thinkingPartialLine.slice(nl + 1);
        }
      }
    } else if (env.event.type === 'turn.delta') {
      turnActive = true;
      flushThinkingLine();
      turnHadAnyStreamedDelta = true;
      if (activeStreamSegmentId === null) {
        activeStreamSegmentId = ++streamSegmentSeq;
        transcriptBlocks.push({
          kind: 'lines',
          lines: [],
          renderedCount: 0,
          streamSegmentId: activeStreamSegmentId,
        });
      }
      streamedRawMarkdown += env.event.delta;
      const rendered = mdStream.push(env.event.delta);
      if (rendered) {
        appendTextToTranscript(rendered, false, activeStreamSegmentId);
      }
    } else if (env.event.type === 'turn.tool_call') {
      turnActive = true;
      flushThinkingLine();
      const flushed = mdStream.flush();
      if (flushed) appendTextToTranscript(flushed, false, activeStreamSegmentId ?? undefined);
      // Commit ONLY the active streamed segment in-place without touching unrelated blocks
      if (activeStreamSegmentId !== null) {
        commitStreamedSegment(activeStreamSegmentId, streamedRawMarkdown);
        activeStreamSegmentId = null;
        streamedRawMarkdown = '';
      }
      const toolName = env.event.tool.toolName;
      const arg = env.event.tool.label !== toolName ? env.event.tool.label : '';
      activeToolThrobber = env.event.tool.label || toolName;
      // Track file paths mutated during this session for Changes Modal `scope === 'session'`
      if (['edit', 'write', 'multi_edit', 'undo_edit'].includes(toolName) && arg) {
        const pathMatch = /(?:^|\s)([^\s:]+\.[A-Za-z0-9_-]+|[^\s:]+\/[^\s:]+)/.exec(arg);
        if (pathMatch?.[1]) sessionTouchedPaths.add(pathMatch[1].replace(/^\.\//, ''));
      }
      const beadIdx = pushWorkTreeEvent({
        kind: 'bead',
        id: `tool:${env.event.tool.callId}`,
        lane: 'spine',
        tool: toolName,
        ...(arg ? { arg } : {}),
        status: 'running',
      });
      activeTools.set(env.event.tool.callId, {
        toolName,
        arg,
        label: env.event.tool.label,
        lane: 'spine',
        startedAt: env.event.tool.startedAt,
        beadIndex: beadIdx,
      });
    } else if (env.event.type === 'turn.tool_result') {
      const resultCallId = env.event.callId;
      const prev = activeTools.get(resultCallId);
      activeTools.delete(resultCallId);
      const nextRunning = [...activeTools.values()].find((t) => t.lane === 'spine');
      activeToolThrobber = nextRunning ? (nextRunning.label || nextRunning.toolName) : undefined;
      const rawDetail = env.event.detail ?? env.event.error ?? '';
      const detailText = replaceInlineDataImages(rawDetail, prev?.label ?? resultCallId);
      const elapsedMs = prev ? Math.max(0, env.event.finishedAt - prev.startedAt) : undefined;
      const toolName = prev?.toolName ?? env.event.callId;
      const isDiffTool = ['edit', 'write', 'multi_edit'].includes(toolName)
        || detailText.includes('\n@@')
        || detailText.startsWith('@@')
        || (detailText.includes('\n+') && detailText.includes('\n-'));
      let diffSummary: string | undefined;
      if (isDiffTool && detailText) {
        const beforeLines: string[] = [];
        const afterLines: string[] = [];
        for (const l of detailText.split('\n')) {
          if (l.startsWith('-') && !l.startsWith('---')) beforeLines.push(l.slice(1));
          else if (l.startsWith('+') && !l.startsWith('+++')) afterLines.push(l.slice(1));
        }
        if (beforeLines.length > 0 || afterLines.length > 0) {
          const sem = computeSemanticDiff(beforeLines.join('\n'), afterLines.join('\n'));
          const chip = formatSemanticDiffChip(sem);
          if (chip) diffSummary = chip;
        }
      }
      const updatedBead: LaneEvent = {
        kind: 'bead',
        id: `tool:${env.event.callId}`,
        lane: prev?.lane ?? 'spine',
        tool: toolName,
        ...(prev?.arg ? { arg: prev.arg } : {}),
        status: env.event.status === 'done' ? 'ok' : 'error',
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        ...(isDiffTool ? { isDiff: true } : {}),
        ...(diffSummary ? { diffSummary } : {}),
        ...(detailText ? { bodyLines: detailText.split('\n').filter(Boolean).slice(0, 80) } : {}),
      };
      if (prev !== undefined && prev.beadIndex >= 0 && workTreeEvents[prev.beadIndex]?.id === updatedBead.id) {
        workTreeEvents[prev.beadIndex] = updatedBead;
      } else {
        pushWorkTreeEvent(updatedBead);
      }
    } else if (env.event.type === 'turn.usage') {
      if (showUsage) {
        const u = env.event.usage;
        if (turnActive) {
          pendingTurnUsage = u;
        } else {
          appendTextToTranscript(formatTurnUsageLine(u));
        }
      }
    } else if (env.event.type === 'turn.completed') {
      flushThinkingLine();
      clearLaneTools('spine');
      if (activeStreamSegmentId !== null) {
        mdStream.flush();
        commitStreamedSegment(activeStreamSegmentId, streamedRawMarkdown);
        activeStreamSegmentId = null;
        streamedRawMarkdown = '';
      } else if (!turnHadAnyStreamedDelta && env.event.content) {
        appendMarkdownBlock(env.event.content);
      }
      turnActive = false;
      turnStartedAt = null;
      activeToolThrobber = undefined;
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      mdStream.reset();
      flushPendingTurnUsage();
      appendTextToTranscript('');
      refreshGitDirty();
    } else if (env.event.type === 'turn.cancelled') {
      flushThinkingLine();
      clearLaneTools('spine');
      if (activeStreamSegmentId !== null) {
        mdStream.flush();
        commitStreamedSegment(activeStreamSegmentId, streamedRawMarkdown);
      }
      turnActive = false;
      turnStartedAt = null;
      activeToolThrobber = undefined;
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      mdStream.reset();
      flushPendingTurnUsage();
      appendTextToTranscript(ansiWrap(theme.warning, '[Turn cancelled]'));
    } else if (env.event.type === 'turn.failed') {
      flushThinkingLine();
      clearLaneTools('spine');
      if (activeStreamSegmentId !== null) {
        mdStream.flush();
        commitStreamedSegment(activeStreamSegmentId, streamedRawMarkdown);
      }
      turnActive = false;
      turnStartedAt = null;
      activeToolThrobber = undefined;
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      mdStream.reset();
      flushPendingTurnUsage();
      for (const failLine of renderTurnFailureLines(env.event.error, theme, deps.noColor)) {
        appendTextToTranscript(failLine);
      }
    }
    syncSpinner();
    renderNow();
  });

  const unsubState = client.subscribeState(() => {
    syncSpinner();
    renderNow();
  });

  const schedulePendingEscapeFlush = (syncFlushStandaloneEsc: boolean, rawChunk: string): void => {
    if (escapeFlushTimer) {
      clearTimeout(escapeFlushTimer);
      escapeFlushTimer = null;
    }
    if (!decoder.hasPendingEscape()) return;
    if (syncFlushStandaloneEsc && rawChunk === '\x1b') {
      for (const ev of decoder.flushEscape()) handleTerminalEvent(ev);
      return;
    }
    escapeFlushTimer = setTimeout(() => {
      escapeFlushTimer = null;
      if (closed) return;
      if (decoder.hasPendingEscape()) {
        for (const ev of decoder.flushEscape()) handleTerminalEvent(ev);
      }
    }, ESCAPE_DISAMBIGUATION_MS);
    (escapeFlushTimer as unknown as { unref?: () => void }).unref?.();
  };

  const feedDecoded = (chunk: string, syncFlushStandaloneEsc = false): void => {
    if (escapeFlushTimer) {
      clearTimeout(escapeFlushTimer);
      escapeFlushTimer = null;
    }
    for (const ev of decoder.feed(chunk)) {
      handleTerminalEvent(ev);
    }
    schedulePendingEscapeFlush(syncFlushStandaloneEsc, chunk);
  };

  const feedRawThroughOscFilter = (raw: string, syncFlushStandaloneEsc: boolean): void => {
    if (paletteProbeListener && !(syncFlushStandaloneEsc && raw === '\x1b')) {
      paletteProbeListener(raw);
      return;
    }
    const { passthrough } = sweepPaletteReplies(raw, applyLateOscReply);
    if (passthrough) {
      feedDecoded(passthrough, syncFlushStandaloneEsc);
    }
  };

  const onStdinData = (buf: Buffer | string): void => {
    const raw = typeof buf === 'string' ? buf : buf.toString('utf8');
    feedRawThroughOscFilter(raw, false);
  };

  const onResize = (): void => {
    rebuildTranscriptLines();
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
    // Re-raise SIGSTOP so the kernel actually suspends the process to the parent shell;
    // SIGCONT restores raw mode and alt-screen when the user runs `fg`.
    try { process.kill(process.pid, 'SIGSTOP'); } catch { /* ignore */ }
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

    // Hydrate daemon's authoritative 6-level autonomy state (`off..yolo`, distinguishing `medium` vs `high`) + fallback posture
    void client.call<{ level?: string; fallbackActive?: boolean }>('autonomy.get', {})
      .then((res) => {
        if (closed) return;
        let dirty = false;
        const nextFallback = Boolean(res?.fallbackActive);
        if (nextFallback !== autonomyFallbackActive) {
          autonomyFallbackActive = nextFallback;
          dirty = true;
        }
        if (explicitAutonomyOverride === undefined) {
          const parsed = res?.level ? parseAutonomyLevel(res.level) : null;
          if (parsed && !sawSettingsUpdate) {
            explicitAutonomyOverride = parsed;
            deps.onAutonomyLevelChanged?.(parsed);
            dirty = true;
          }
        }
        if (dirty) renderNow();
      })
      .catch(() => {});

    refreshGitDirty();

    // Non-blocking bounded OSC 10/11/4 probe on startup so both `auto` theme AND `dimGrid`
    // receive real terminal foreground/background colors
    triggerPaletteProbe();

    syncSpinner();
    renderNow();

    deps.onReadyController?.({
      getLastFrame: () => compositor.getLastFrame(),
      feedInput: (raw) => {
        feedRawThroughOscFilter(raw, true);
      },
      openWorkspaceModal,
      exit: () => finishLoop?.(),
    });

    if (deps.initialPrompt?.trim()) {
      submitPromptText(deps.initialPrompt);
    }
  }).finally(async () => {
    closed = true;
    stopSubscriptionPoll();
    paletteProbeListener = null;
    if (escapeFlushTimer) { clearTimeout(escapeFlushTimer); escapeFlushTimer = null; }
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
