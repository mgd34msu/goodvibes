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
import { assertWithinWorkspace, runContained, runInteractiveTtyCommand } from '@goodvibes/sandbox';
import {
  CORE_SLASH_COMMANDS,
  PARAMETERIZED_SLASH_COMMANDS,
  redactCommandLineForHistory,
  type SlashCommandContext,
  type SlashCommandDef,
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
  TUI_SHORTCUTS_HELP_LINES,
  TerminalInputDecoder,
  TuiCompositor,
  type CompositorModalState,
  type CompositorSearchState,
  type ScreenFrame,
  type TerminalEvent,
} from './compositor.ts';
import { sanitizeImageAlt } from './inline-images.ts';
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
  computeContextInspectorMaxScrollBack,
  computeModalBodyHeight,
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
import { ansiBold, ansiWrap, getAllTuiThemes, isLightTuiTheme, type TuiThemePalette } from './themes.ts';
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
      recentCommits: string[];
      selectedIndex: number;
      commentMode: boolean;
      commentDraft: string;
      commitMode: boolean;
      commitDraft: string;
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
      editingId?: string | undefined;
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
  | { readonly kind: 'lines'; readonly lines: readonly string[]; renderedCount: number; readonly streamSegmentId?: number | undefined }
  | { readonly kind: 'markdown'; readonly source: string; renderedCount: number; readonly streamSegmentId?: number | undefined };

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
      readonly openWorkspaceModal: (kind: WorkspaceModalKind) => Promise<void>;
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
    for (const m of initialMessages) {
      if (m.role === 'user') {
        const userLines = stripAllAnsi(m.content).replace(/\r\n?/g, '\n').split('\n');
        userLines.forEach((line, idx) => {
          const prefix = idx === 0 ? `${ansiWrap(theme.accent, '❯')} ` : '  ';
          appendTextToTranscript(`${prefix}${ansiBold(line, !deps.noColor)}`);
        });
      } else if (m.role === 'assistant' && m.content) {
        appendMarkdownBlock(m.content);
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
    const isLight = isLightTuiTheme(getTheme());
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
        recentCommits: wm.recentCommits,
        ...(wm.commentMode ? { commentDraft: wm.commentDraft } : {}),
        ...(wm.commitMode ? { commitDraft: wm.commitDraft } : {}),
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
        form: { ...wm.form, focusedField: wm.formField, ...(wm.editingId ? { editingId: wm.editingId } : {}) },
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

    const isLight = isLightTuiTheme(theme);

    // Paint live multi-lane Work Tree whenever events exist so folds/focus render visibly!
    if (workTreeEvents.length > 0) {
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
      const servers: McpWorkspaceServerEntry[] = mcpRes.servers.map((s) => ({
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
      closeModal(null);
      return;
    }

    if (wm.kind === 'context') {
      const ctxData = getContextInspectorData();
      const maxScrollBack = computeContextInspectorMaxScrollBack(
        ctxData.messages.length,
        computeModalBodyHeight(getSize().rows),
        ctxData.warnCompact,
      );
      if (nav === 'move-up' || ev.name === 'up') {
        wm.scrollBack = Math.min(maxScrollBack, wm.scrollBack + 1);
        renderNow();
      } else if (nav === 'move-down' || ev.name === 'down') {
        wm.scrollBack = Math.max(0, Math.min(maxScrollBack, wm.scrollBack) - 1);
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
                }
                setTransientStatus(`Committed: ${msg.slice(0, 60)}`);
              })
              .catch((err) => setTransientStatus(`Git commit error: ${err instanceof Error ? err.message : String(err)}`));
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
              }
              setTransientStatus(`Reverted ${revertingHunk ? 'hunk in ' : ''}${cur.path}`);
            })
            .catch((err) => setTransientStatus(`Git revert error: ${err instanceof Error ? err.message : String(err)}`));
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
          wm.files[wm.selectedIndex] = { ...cur, reviewed: !cur.reviewed };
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
        if (ev.char === 'y' || ev.char === 'Y') {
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
              }
              setTransientStatus(`Removed MCP server "${id}"`);
              renderNow();
            })
            .catch((err) => {
              setTransientStatus(`MCP remove failed: ${err instanceof Error ? err.message : String(err)}`);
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
                }
                setTransientStatus(`${editingId ? 'Updated' : 'Connected & saved'} MCP server "${id}"`);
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
        wm.editingId = undefined;
        wm.form = { name: '', scope: 'project', transport: 'stdio', target: '' };
        wm.formField = 0;
        renderNow();
      } else if (ev.char === 'e' && wm.query === '') {
        const cur = filtered[wm.selectedIndex];
        if (cur) {
          wm.mode = 'form';
          wm.editingId = cur.id;
          wm.form = { name: cur.id, scope: cur.scope, transport: cur.transport, target: cur.target };
          wm.formField = 0;
          renderNow();
        }
      } else if (ev.char === 'd' && wm.query === '') {
        const cur = filtered[wm.selectedIndex];
        if (cur) {
          wm.confirmRemoveId = cur.id;
          renderNow();
        }
      } else if (ev.char === 'r' && wm.query === '') {
        void client.call<{
          servers: Array<{ id: string; transport?: string; toolCount?: number; status?: string; target?: string }>;
        }>('mcp.servers.list', {})
          .then((mcpRes) => {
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
            }
            setTransientStatus(`Reloaded MCP runtime (${(mcpRes.servers ?? []).length} servers)`);
          })
          .catch((err) => setTransientStatus(`MCP reload failed: ${err instanceof Error ? err.message : String(err)}`));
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
            });
          } else if (f.id === 'model' && typeof f.value === 'string') {
            const nextModel = f.value.trim();
            const modelParam = !nextModel || nextModel === 'auto' ? null : nextModel;
            saveTasks.push({
              topicIdx: tIdx,
              fieldIdx: fIdx,
              label: f.label,
              run: () => client.call('session.update', { sessionId: activeSessionId, model: modelParam }),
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
    await client.call('autonomy.set', { level: nextLvl }).catch(() => {});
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
    openWorkspaceModal: async (kind: WorkspaceModalKind) => {
      await openWorkspaceModal(kind);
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
    const items: PickerItem[] = [
      { id: '__modal:model', label: 'Model Workspace', category: 'Modal', detail: 'Grouped by provider, family, pricing, and quality tier' },
      { id: '__modal:autonomy', label: 'Autonomy Level Dial', category: 'Modal', detail: AUTONOMY_LEVELS.join(' · ') },
      { id: '__modal:driver', label: 'Switch Harness / Driver', category: 'Modal', detail: 'GoodVibes Native, Claude Code, Codex, OpenCode, Muse, ACP' },
      { id: '__modal:mode', label: 'Switch Permission Mode', category: 'Modal', detail: PERMISSION_MODES.join(' · ') },
      { id: '__modal:effort', label: 'Set Reasoning Effort', category: 'Modal', detail: REASONING_EFFORTS.join(' · ') },
      { id: '__modal:context', label: 'Context Inspector', category: 'Modal', detail: 'Inspect token budget, breakdown, and active messages' },
      { id: '__modal:compaction', label: 'Compaction Preview & History', category: 'Modal', detail: 'Inspect context compaction eligibility and snapshots' },
      { id: '__modal:diff', label: 'Changes & Diff Review', category: 'Modal', detail: 'Working tree diff, semantic symbols, and review comments' },
      { id: '__modal:blocks', label: 'Transcript Block Actions (Copy/Save/Bookmark)', category: 'Modal', detail: 'Copy, save, or bookmark any assistant reply or code block' },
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
    if (picked.id === '__modal:blocks') { await openBlockActionsModal(); return; }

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
        await applyAutonomyLevel(nextLvl);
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
        ioHooks.setThemeId(tPicked.id);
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
    const cleanHist = redactCommandLineForHistory(trimmed, slashMap);
    liveHistory.unshift(cleanHist);
    if (liveHistory.length > 500) liveHistory.length = 500;
    composer.setHistory(liveHistory);
    compositor.scrollToBottom();
    if (!trimmed.startsWith('/') && !trimmed.startsWith('!')) {
      const theme = getTheme();
      const userLines = stripAllAnsi(trimmed).replace(/\r\n?/g, '\n').split('\n');
      userLines.forEach((line, idx) => {
        const prefix = idx === 0 ? `${ansiWrap(theme.accent, '❯')} ` : '  ';
        appendTextToTranscript(`${prefix}${ansiBold(line, !deps.noColor)}`);
      });
      if (workTreeEvents.length === 0) {
        pushWorkTreeEvent({ kind: 'head', id: 'head', label: getActiveSession().title });
      }
      pushWorkTreeEvent({ kind: 'turn', id: `turn:${++workTreeEventSeq}`, label: stripAllAnsi(trimmed).slice(0, 80) });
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
      }
      return;
    }

    if (ev.kind === 'mouse_down' || ev.kind === 'mouse_drag' || ev.kind === 'mouse_up') {
      if (modal) return;
      const frame = compositor.getLastFrame();
      if (!frame || frame.historyLines.length === 0) return;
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
        'top',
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
      if (!deps.quiet) {
        appendTextToTranscript(formatTurnUsageLine(u));
      }
    };
    if (env.event.type === 'turn.started') {
      clearLaneTools('spine');
      turnHadAnyStreamedDelta = false;
      turnActive = true;
      pendingTurnUsage = null;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      thinkingPartialLine = '';
      mdStream.reset();
    } else if (env.event.type === 'turn.thinking_delta') {
      turnActive = true;
      if (deps.verbose) {
        thinkingPartialLine += env.event.delta.replace(/\r\n?/g, '\n');
        const nl = thinkingPartialLine.lastIndexOf('\n');
        if (nl >= 0) {
          appendStyledLines(thinkingPartialLine.slice(0, nl), (line) => ansiWrap(theme.muted, line));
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
      if (!deps.quiet) {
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
      if (workTreeEvents.length > 0 && env.event.content) {
        pushWorkTreeEvent({
          kind: 'answer',
          id: `ans:${++workTreeEventSeq}`,
          label: env.event.content.replace(/\s+/g, ' ').slice(0, 72),
        });
      }
      turnActive = false;
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      mdStream.reset();
      flushPendingTurnUsage();
      appendTextToTranscript('');
    } else if (env.event.type === 'turn.cancelled') {
      flushThinkingLine();
      clearLaneTools('spine');
      if (activeStreamSegmentId !== null) {
        mdStream.flush();
        commitStreamedSegment(activeStreamSegmentId, streamedRawMarkdown);
      }
      turnActive = false;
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
      turnHadAnyStreamedDelta = false;
      activeStreamSegmentId = null;
      streamedRawMarkdown = '';
      mdStream.reset();
      flushPendingTurnUsage();
      appendTextToTranscript(`Error: ${stripAllAnsi(env.event.error)}`, true);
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

    // Hydrate daemon's authoritative 6-level autonomy state (`off..yolo`, distinguishing `medium` vs `high`)
    if (explicitAutonomyOverride === undefined) {
      void client.call<{ level?: string }>('autonomy.get', {})
        .then((res) => {
          if (closed) return;
          const parsed = res?.level ? parseAutonomyLevel(res.level) : null;
          if (parsed && explicitAutonomyOverride === undefined && !sawSettingsUpdate) {
            explicitAutonomyOverride = parsed;
            deps.onAutonomyLevelChanged?.(parsed);
            renderNow();
          }
        })
        .catch(() => {});
    }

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
