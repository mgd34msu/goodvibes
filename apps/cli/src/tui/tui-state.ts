import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { GoodVibesClient, RouteKind } from '@goodvibes/client-runtime';
import {
  autonomyLevelToPermissionMode,
  permissionModeToAutonomyLevel,
  type ApprovalRecord,
  type AttachmentRecord,
  type AutonomyLevel,
  type PermissionMode,
  type SessionRecord,
  type ToolActivitySummary,
} from '@goodvibes/contracts';
import type {
  CliHostsListResult,
  CliHostSummary,
  CliHostSwitchResult,
  SavedHostProfile,
} from '../cli-hosts.ts';
import type {
  ResourceInspectorModalKind,
  SlashCommandContext,
  SlashCommandDef,
  WorkspaceModalKind,
  WorkspaceModalOptions,
} from '../commands.ts';
import type { RenderedPluginPanelData } from '../plugin-command.ts';
import { formatPluginPromptLines, type ParsedPluginPromptEvent } from '../plugin-ui-events.ts';
import { StreamingDeltaDeduplicator } from '../stream-dedup.ts';
import { sanitizeStyledAnsi, stripAllAnsi, stripDangerousAnsi } from './ansi-sanitize.ts';
import { probeTermCaps, type Line } from './cell-grid.ts';
import { ComposerBuffer, createPasteBurstGuard } from './composer.ts';
import {
  renderUserMessageCard,
  TerminalInputDecoder,
  TuiCompositor,
  type CompositorModalState,
  type CompositorSearchState,
  type ScreenFrame,
} from './compositor.ts';
import type { FrameSchedulerOptions, RenderPriority } from './frame-scheduler.ts';
import { sanitizeImageAlt } from './inline-images.ts';
import { KeybindingsManager } from './keybindings.ts';
import type {
  ChangedFileEntry,
  ChangesViewScope,
  CompactionHistoryEntry,
  DriverModalEntry,
  ExposureEntry,
  HostModalEntry,
  McpWorkspaceServerEntry,
  ModelCatalogEntry,
  ModelCategoryFilter,
  ModelGroupBy,
  ModuleModalEntry,
  NeverRunEntry,
  OnboardingField,
  OnboardingTopic,
  PermissionRuleEntry,
  PermissionsTab,
  PluginBundleSummaryEntry,
  PluginConfirmAction,
  PluginModalEntry,
  PluginPanelModalEntry,
  ProviderFilterTab,
  ProviderModalEntry,
  ProviderOAuthModalState,
  ResourceInspectorItem,
  SessionModalEntry,
  SettingsModalEntry,
  SubscriptionAuthKind,
} from './modals.ts';
import type { PickerItem } from './palette.ts';
import {
  createBracketedPasteTrackerState,
  type BracketedPasteTrackerState,
  type TerminalPalette,
} from './palette-probe.ts';
import type { MarkdownRow } from './markdown-table.ts';
import { renderMarkdownRows, StreamingMarkdownRenderer } from './renderer.ts';
import { BookmarkStore, SelectionManager, type ClipboardContent, type CopyOutcome } from './selection-clipboard.ts';
import { SyntaxHighlighter } from './syntax-highlighter.ts';
import { ansiWrap, getThemeTokens, type TuiThemePalette } from './themes.ts';
import { selectTextRow, textRowBlock } from './tree-row.ts';
import {
  appendTreeProse,
  createTurnTree,
  finishTurnTree,
  paintTurnTree,
  putTreeEvent,
  toolBead,
  type TurnOutcome,
  type TurnTree,
  type TurnTreePaintContext,
} from './turn-tree.ts';
import {
  detectLaneGlyphMode,
  LANE_GLYPHS,
  WorkTreeFocusController,
  WorkTreeFoldStore,
  type PaintedWorkTree,
  type PaintedWorkTreeBlock,
} from './work-tree.ts';
import { markdownToTranscriptRow, type TranscriptRow } from './wrap-cache.ts';

export const MAX_TRANSCRIPT_LINES = 10_000;
export const ESCAPE_DISAMBIGUATION_MS = 25;
export const ESCAPE_SEQUENCE_CONTINUATION_MS = 1_000;
export const PASTE_INACTIVITY_TIMEOUT_MS = 10_000;

export type { WorkspaceModalKind } from '../commands.ts';

export type ActiveWorkspaceModal =
  | {
      readonly kind: 'context';
      readonly sessionId?: string | undefined;
      scrollBack: number;
    }
  | {
      readonly kind: 'compaction';
      readonly sessionId?: string | undefined;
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
      readonly sessionId?: string | undefined;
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
      setKeyTarget?: { readonly id: string; readonly displayName: string; readonly apiKeyEnv?: string | undefined } | undefined;
      oauthInfo?: ProviderOAuthModalState | undefined;
      refreshing: boolean;
      statusNotice?: string | undefined;
      loadTicket: number;
    }
  | {
      readonly kind: 'drivers';
      readonly sessionId?: string | undefined;
      drivers: DriverModalEntry[];
      selectedIndex: number;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'permissions';
      readonly sessionId?: string | undefined;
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
      readonly sessionId?: string | undefined;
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
      readonly sessionId?: string | undefined;
      topicIndex: number;
      selectedIndex: number;
      fieldsByTopic: Record<OnboardingTopic, OnboardingField[]>;
      pendingYoloConfirm?: boolean | undefined;
    }
  | {
      readonly kind: 'settings';
      readonly sessionId?: string | undefined;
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
    }
  | {
      readonly kind: 'plugins';
      plugins: PluginModalEntry[];
      bundles: PluginBundleSummaryEntry[];
      query: string;
      selectedIndex: number;
      confirmAction?: PluginConfirmAction | undefined;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'panels';
      panels: PluginPanelModalEntry[];
      selectedPanelIndex: number;
      renderedPanel: RenderedPluginPanelData | null;
      loading: boolean;
      error?: string | undefined;
      scrollOffset: number;
      selectedActionIndex: number;
      activeTabId?: string | undefined;
      formEditing: boolean;
      formValues: Record<string, string | boolean>;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'hosts';
      mode: 'browse' | 'form';
      hosts: HostModalEntry[];
      query: string;
      selectedIndex: number;
      confirmRemoveId?: string | undefined;
      statusNotice?: string | undefined;
      powerSummary?: string | undefined;
      formField: 0 | 1 | 2 | 3 | 4;
      form: {
        label: string;
        url: string;
        relayUrl: string;
        routeTier: RouteKind;
        isDefault: boolean;
      };
    };

export function isSessionScopedWorkspaceModal(wm: ActiveWorkspaceModal | null): boolean {
  if (!wm) return false;
  switch (wm.kind) {
    case 'permissions':
    case 'compaction':
    case 'context':
    case 'model':
    case 'drivers':
    case 'settings':
    case 'setup':
    case 'sessions':
      return true;
    case 'inspector':
      return wm.resourceKind === 'checkpoints';
    default:
      return false;
  }
}

export type TranscriptBlock =
  | { readonly kind: 'lines'; readonly lines: readonly TranscriptRow[]; renderedCount: number; readonly streamSegmentId?: number | undefined }
  | { readonly kind: 'markdown'; readonly source: string; renderedCount: number; readonly streamSegmentId?: number | undefined }
  /** A turn that used tools: its rows are painted here at render time, so it holds none of `transcriptLines`. */
  | { readonly kind: 'tree'; readonly tree: TurnTree; renderedCount: 0; readonly streamSegmentId?: undefined };

export interface FullScreenTuiController {
  readonly getLastFrame: () => ScreenFrame | null;
  readonly feedInput: (raw: string) => void;
  readonly openWorkspaceModal: (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => Promise<void>;
  readonly exit: () => void;
}

export interface PluginSlashCommandEntry {
  readonly name: string;
  readonly summary: string;
  readonly pluginId?: string | undefined;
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
  readonly sshActive?: boolean | undefined;
  readonly toolCount: number;
  readonly lastSessionId?: string | undefined;
  readonly initialHistory: readonly string[];
  readonly commands: readonly SlashCommandDef[];
  readonly slashMap: ReadonlyMap<string, SlashCommandDef>;
  readonly initialPluginCommands?: readonly PluginSlashCommandEntry[] | undefined;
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
      readonly getApprovalShownAt?: ((approvalId: string) => number | undefined) | undefined;
      readonly getVisibleApprovalId?: (() => string | undefined) | undefined;
      readonly refreshTools?: (() => Promise<void>) | undefined;
      readonly resetHostState?: (() => void) | undefined;
      readonly exitTui: () => void;
    },
    attachments?: readonly AttachmentRecord[],
  ) => Promise<void>;
  /** Replaces the OS clipboard as what a paste key reads. */
  readonly readClipboard?: (() => Promise<ClipboardContent>) | undefined;
  /** Replaces the desktop as what opens a file; false when nothing could. */
  readonly openFile?: ((path: string) => boolean) | undefined;
  readonly initialPrompt?: string | undefined;
  readonly onSessionChanged?: ((id: string) => void) | undefined;
  readonly onModeOverrideChanged?: ((mode: PermissionMode | undefined) => void) | undefined;
  readonly onAutonomyLevelChanged?: ((level: AutonomyLevel | undefined) => void) | undefined;
  readonly getActiveHostSummary?: (() => CliHostSummary | undefined) | undefined;
  readonly listHosts?: (() => Promise<CliHostsListResult>) | undefined;
  readonly switchHost?: ((target: string) => Promise<CliHostSwitchResult>) | undefined;
  readonly saveHostProfile?: ((profile: SavedHostProfile) => Promise<readonly SavedHostProfile[]> | readonly SavedHostProfile[]) | undefined;
  readonly removeHostProfile?: ((id: string) => Promise<readonly SavedHostProfile[]> | readonly SavedHostProfile[]) | undefined;
  readonly buildCmdContext?: (() => SlashCommandContext) | undefined;
  /** Optional testable I/O hooks (defaulting to `process.stdout`/`process.stdin`). */
  readonly writeStdout?: ((ansi: string) => void) | undefined;
  readonly getSize?: (() => { readonly cols: number; readonly rows: number }) | undefined;
  readonly subscribeStdin?: ((listener: (chunk: string) => void) => () => void) | undefined;
  readonly paletteProbeTimeoutMs?: number | undefined;
  readonly onReadyController?: ((ctrl: FullScreenTuiController) => void) | undefined;
  /** When `true`, flush renders synchronously (default for injectable test harnesses); `false` enables 16ms 60fps coalescing in live TTYs. */
  readonly syncRender?: boolean | undefined;
  /** Optional scheduler clock/timer hooks for deterministic frame-coalescing tests. */
  readonly frameSchedulerOptions?: Omit<FrameSchedulerOptions, 'syncRender'> | undefined;
}

export interface RpcModelCatalogItem {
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
}

export interface RpcModelCatalogResponse {
  readonly models: readonly RpcModelCatalogItem[];
  readonly fetchedAt?: number | null | undefined;
  readonly stale?: boolean | undefined;
  readonly refreshedProviders?: number | undefined;
  readonly modelsDevStatus?: string | undefined;
  readonly sources?: { readonly modelsDev?: number; readonly liveProviders?: number; readonly builtin?: number } | undefined;
}

export interface ActiveToolInfo {
  toolName: string;
  label: string;
  lane: string;
  startedAt: number;
}

export interface TuiSessionState {
  readonly deps: FullScreenTuiDeps;
  readonly client: GoodVibesClient;
  readonly cwd: string;
  readonly dataDir: string;
  readonly commands: readonly SlashCommandDef[];
  readonly slashMap: ReadonlyMap<string, SlashCommandDef>;
  pluginCommands: PluginSlashCommandEntry[];
  readonly writeStdout: (ansi: string) => void;
  readonly getSize: () => { readonly cols: number; readonly rows: number };

  activeSessionId: string;
  themeId: string;
  toolCount: number;
  activeModeOverride: PermissionMode | undefined;
  explicitAutonomyOverride: AutonomyLevel | undefined;
  sawSettingsUpdate: boolean;
  fleetPaneOpen: boolean;
  showThinking: boolean;
  showUsage: boolean;
  statusMessage: string | undefined;
  statusClearTimer: ReturnType<typeof setTimeout> | null;
  escapeFlushTimer: ReturnType<typeof setTimeout> | null;
  pasteTimeoutTimer: ReturnType<typeof setTimeout> | null;
  pendingYoloConfirmUntil: number;

  readonly liveHistory: string[];
  readonly composer: ComposerBuffer;
  readonly decoder: TerminalInputDecoder;
  readonly deltaDedup: StreamingDeltaDeduplicator;
  readonly pasteGuard: ReturnType<typeof createPasteBurstGuard>;
  readonly approvalPasteGuard: ReturnType<typeof createPasteBurstGuard>;
  readonly syntaxHighlighter: SyntaxHighlighter;
  readonly selection: SelectionManager;
  kbSelCursor: { row: number; col: number } | null;
  readonly bookmarks: BookmarkStore;
  readonly foldStore: WorkTreeFoldStore;
  readonly workTreeFocus: WorkTreeFocusController;
  /** The running turn's tree, once it has used a tool. */
  activeTree: TurnTree | null;
  /** Child sessions still working, each on its lane of the tree that spawned it. */
  readonly childSessionLanes: Map<string, { readonly lane: string; readonly title: string; readonly tree: TurnTree }>;
  readonly sessionTouchedPaths: Set<string>;
  /** Every tree in the transcript as last painted, one after the other, for keyboard focus. */
  cachedWorkTree: PaintedWorkTree;
  /** The row the mouse button went down on. */
  pressedTreeRow: string | undefined;
  workspaceModalCache?: {
    readonly key: string;
    readonly wmRef: ActiveWorkspaceModal;
    readonly layer: CompositorModalState;
  } | undefined;
  readonly compactionHistory: CompactionHistoryEntry[];
  readonly keybindings: KeybindingsManager;
  probedPalette: TerminalPalette | undefined;
  readonly compositor: TuiCompositor;

  readonly transcriptBlocks: TranscriptBlock[];
  readonly transcriptLines: TranscriptRow[];
  thinkingPartialLine: string;
  turnHadAnyStreamedDelta: boolean;
  turnActive: boolean;
  pendingTurnUsage: { readonly inputTokens: number; readonly outputTokens: number; readonly costUsd?: number | undefined } | null;
  activeStreamSegmentId: number | null;
  streamSegmentSeq: number;
  streamedRawMarkdown: string;
  readonly activeTools: Map<string, ActiveToolInfo>;
  /** Tool outputs being fetched, by row. */
  readonly loadingOutputs: Map<string, Promise<void>>;
  readonly mdStream: StreamingMarkdownRenderer;

  modal: CompositorModalState | null;
  activeWorkspaceModal: ActiveWorkspaceModal | null;
  modalResolve: ((picked: PickerItem | null) => void) | null;
  search: CompositorSearchState;
  slashCompletionIndex: number;
  slashSelectionMoved: boolean;
  autonomyFallbackActive: boolean;
  gitDirty: boolean;
  lastSlashQuery: string;
  turnStartedAt: number | null;
  activeToolThrobber: string | undefined;
  closed: boolean;
  spinnerInterval: ReturnType<typeof setInterval> | null;
  subscriptionPollTimer: ReturnType<typeof setInterval> | null;
  modelCatalogLoadSeq: number;
  hostGen: number;
  modalGen: number;
  sessionSwitchGen: number;
  changesLoadSeq: number;
  mcpLoadSeq: number;
  finishLoop: (() => void) | null;
  lineChain: Promise<void>;
  paletteProbeListener: ((chunk: string) => void) | null;
  paletteProbeRunning: boolean;
  readonly pasteTrackerState: BracketedPasteTrackerState;
  readonly resolvingApprovalIds: Set<string>;
  shownApprovalId: string | undefined;
  shownApprovalAt: number;
  pendingApprovalScopeConfirm: {
    readonly approvalId: string;
    readonly scope: 'session' | 'workspace';
    readonly armedAt: number;
    readonly expiresAt: number;
  } | null;
  readonly pendingPluginPrompts: ParsedPluginPromptEvent[];
  readonly pluginStatusItems: Map<string, string>;
  readonly pluginWidgets: Map<string, string>;
}

export interface TuiSessionActions {
  readonly renderNow: () => void;
  readonly scheduleRender?: ((priority?: RenderPriority) => void) | undefined;
  readonly setTransientStatus: (msg: string, ms?: number) => void;
  readonly syncSpinner: () => void;
  readonly stopSubscriptionPoll: () => void;
  readonly cancelSubscriptionAuth: (cancelRemote?: boolean) => void;
  readonly closeModal: (picked: PickerItem | null) => void;
  readonly openWorkspaceModal: (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => Promise<void>;
  readonly refreshPluginCommands?: (() => Promise<void>) | undefined;
  readonly openShortcutsModal: () => void;
  readonly openApprovalDetailModal: (approval: ApprovalRecord) => void;
  readonly applyAutonomyLevel: (nextLvl: AutonomyLevel) => Promise<void>;
  readonly triggerModelWorkspaceRefresh: (wm: Extract<ActiveWorkspaceModal, { kind: 'model' }>, force: boolean) => void;
  readonly loadProvidersForModal: () => Promise<ProviderModalEntry[]>;
  readonly startSubscriptionAuthFlow: (wm: Extract<ActiveWorkspaceModal, { kind: 'providers' }>, subProvider: SubscriptionAuthKind) => void;
  readonly refreshGitDirty: () => void;
  readonly refreshAutonomyFallback: () => void;
  readonly resyncActiveSession: (notice?: string) => void;
  readonly setThemeId: (id: string) => void;
  readonly setSessionId: (id: string) => void;
  readonly executeSlashLine: (line: string) => Promise<void>;
  readonly runWithSuspendedTty: (fn: () => void) => void;
  readonly completeComposerToken: () => void;
  readonly submitPromptText: (rawText: string, images?: readonly AttachmentRecord[]) => void;
  readonly submitComposer: () => void;
  readonly openCommandPalette: () => Promise<void>;
  readonly openHistorySearch: () => Promise<void>;
  readonly openBlockActionsModal: () => Promise<void>;
  readonly openExternalEditorNow: () => void;
  readonly copyActiveSelection: () => boolean;
}

/**
 * Fixed-point VT500 sanitizer preserving non-concealing SGR colors (`\x1b[...m`)
 * and validated OSC 8 hyperlinks while blocking nested escape smuggling, conceal (`\x1b[8m`),
 * private CSI (`\x1b[>4;2m`), DCS/PM/SOS/APC, unterminated OSC, C0/C1 controls, and bidi overrides.
 */
export function sanitizeTranscriptAnsi(raw: string): string {
  return sanitizeStyledAnsi(raw);
}

export function formatCopyReceipt(outcome: CopyOutcome, label: string): string {
  if (outcome === 'copied') return `Copied ${label} to clipboard`;
  if (outcome === 'sent') return `Sent ${label} to terminal clipboard (OSC 52)`;
  return `Clipboard copy failed for ${label} — no clipboard tool or TTY available`;
}

export function extractTranscriptActionBlocks(
  blocks: readonly TranscriptBlock[],
): Array<{ readonly id: string; readonly kind: 'code' | 'prose'; readonly label: string; readonly ext: string; readonly content: string }> {
  const out: Array<{ readonly id: string; readonly kind: 'code' | 'prose'; readonly label: string; readonly ext: string; readonly content: string }> = [];
  let seq = 0;
  const replies = blocks.flatMap((blk) => {
    if (blk.kind === 'markdown') return [{ source: blk.source }];
    if (blk.kind !== 'tree') return [];
    return blk.tree.events.flatMap((ev) =>
      (ev.kind === 'row' || ev.kind === 'answer') && ev.markdown !== undefined ? [{ source: ev.markdown }] : []);
  });
  for (const blk of replies) {
    if (!blk.source.trim()) continue;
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
      out.push({
        id: `code:${seq}:${codeSeq}`,
        kind: 'code',
        label: `Code block (${lang}): ${preview}`,
        ext: lang === 'typescript' ? 'ts' : lang === 'javascript' ? 'js' : lang === 'python' ? 'py' : lang || 'txt',
        content: body,
      });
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
export function replaceInlineDataImages(rawDetail: string, fallbackLabel: string): string {
  return rawDetail.includes('data:image/')
    ? rawDetail.replace(DATA_IMAGE_INLINE_RE, () => `[Image: ${sanitizeImageAlt(fallbackLabel)}]`)
    : rawDetail;
}

/**
 * Safely read a saved bookmark file inside `savedDir` (which legitimately resides under
 * `~/.goodvibes/v4/saved-blocks`, so `assertWithinWorkspace` must NOT be used on it).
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

export function mapRpcModelToEntry(m: RpcModelCatalogItem, curModel: string | undefined): ModelCatalogEntry {
  return {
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
  };
}

export function createInitialTuiState(deps: FullScreenTuiDeps): TuiSessionState {
  const { client, cwd, dataDir, commands, slashMap } = deps;
  const writeStdout = deps.writeStdout ?? ((ansi: string) => { process.stdout.write(ansi); });
  const getSize = deps.getSize ?? (() => ({
    cols: process.stdout.columns ?? 100,
    rows: process.stdout.rows ?? 30,
  }));

  const liveHistory = [...deps.initialHistory];
  const composer = new ComposerBuffer(liveHistory);
  const decoder = new TerminalInputDecoder();
  const deltaDedup = new StreamingDeltaDeduplicator();
  const pasteGuard = createPasteBurstGuard();
  const approvalPasteGuard = createPasteBurstGuard();
  const syntaxHighlighter = new SyntaxHighlighter();
  const selection = new SelectionManager();
  const bookmarks = new BookmarkStore(join(dataDir, 'bookmarks.json'), join(dataDir, 'saved-blocks'));
  const foldStore = new WorkTreeFoldStore(join(dataDir, 'worktree-folds.json'));
  const workTreeFocus = new WorkTreeFocusController();
  const keybindings = new KeybindingsManager(join(dataDir, 'keybindings.json'));
  keybindings.registerContext({
    id: 'composer',
    title: 'Composer & Navigation',
    global: true,
    actions: [
      { id: 'composer.line-start', label: 'Move to line start', defaultBindings: ['ctrl+a', 'home'] },
      { id: 'composer.line-end', label: 'Move to line end', defaultBindings: ['ctrl+e', 'end'] },
      { id: 'composer.undo', label: 'Undo composer edit', defaultBindings: ['ctrl+z'] },
      { id: 'composer.paste', label: 'Paste text or an image', defaultBindings: ['ctrl+v', 'ctrl+shift+v', 'shift+insert'] },
      { id: 'composer.word-left', label: 'Move word left', defaultBindings: ['alt+b', 'alt+left', 'ctrl+left'] },
      { id: 'composer.word-right', label: 'Move word right', defaultBindings: ['alt+f', 'alt+right', 'ctrl+right'] },
      { id: 'scroll.page-up', label: 'Scroll transcript page up', defaultBindings: ['pageup'] },
      { id: 'scroll.page-down', label: 'Scroll transcript page down', defaultBindings: ['pagedown', 'alt+down'] },
      { id: 'scroll.bottom', label: 'Scroll transcript to bottom', defaultBindings: ['ctrl+end'] },
      { id: 'scroll.top', label: 'Scroll transcript to top', defaultBindings: ['ctrl+home'] },
      { id: 'blocks.actions', label: 'Open transcript block actions', defaultBindings: ['alt+a'] },
    ],
  });

  const baseCaps = probeTermCaps(process.stdout.isTTY ? process.stdout : undefined, process.env);
  const compositor = new TuiCompositor(
    writeStdout,
    getSize,
    deps.noColor ? { ...baseCaps, capability: 'none' } : baseCaps,
  );

  let state!: TuiSessionState;
  // In full-screen alt-screen compositor mode, NEVER write raw out-of-band Kitty/iTerm2 escape sequences
  // directly to stdout (doing so scrolls/corrupts the alt-screen buffer and desyncs `frontBuffer`).
  // Markdown already renders sanitized `[Image: <alt>]` placeholders inside the composited cell grid.
  const mdStream = new StreamingMarkdownRenderer(() => getTuiTheme(state), undefined, {
    syntaxHighlighter,
    inlineImages: false,
    isCodeOpen: () => false,
    terminalBg: () => state.probedPalette?.background,
  });

  state = {
    deps,
    client,
    cwd,
    dataDir,
    commands,
    slashMap,
    pluginCommands: deps.initialPluginCommands ? [...deps.initialPluginCommands] : [],
    writeStdout,
    getSize,
    activeSessionId: deps.initialSession.id,
    themeId: deps.initialThemeId,
    toolCount: deps.toolCount,
    activeModeOverride: deps.initialModeOverride,
    explicitAutonomyOverride: deps.initialAutonomyLevel,
    sawSettingsUpdate: false,
    fleetPaneOpen: deps.initialAgentPaneOpen,
    showThinking: deps.verbose,
    showUsage: !deps.quiet,
    statusMessage: undefined,
    statusClearTimer: null,
    escapeFlushTimer: null,
    pasteTimeoutTimer: null,
    pendingYoloConfirmUntil: 0,
    liveHistory,
    composer,
    decoder,
    deltaDedup,
    pasteGuard,
    approvalPasteGuard,
    syntaxHighlighter,
    selection,
    kbSelCursor: null,
    bookmarks,
    foldStore,
    workTreeFocus,
    activeTree: null,
    childSessionLanes: new Map(),
    sessionTouchedPaths: new Set(),
    cachedWorkTree: { lines: [], blocks: [] },
    pressedTreeRow: undefined,
    compactionHistory: [],
    keybindings,
    probedPalette: undefined,
    compositor,
    transcriptBlocks: [],
    transcriptLines: [],
    thinkingPartialLine: '',
    turnHadAnyStreamedDelta: false,
    turnActive: false,
    pendingTurnUsage: null,
    activeStreamSegmentId: null,
    streamSegmentSeq: 0,
    streamedRawMarkdown: '',
    activeTools: new Map(),
    loadingOutputs: new Map(),
    mdStream,
    modal: null,
    activeWorkspaceModal: null,
    modalResolve: null,
    search: { active: false, query: '', matchIndex: 0 },
    slashCompletionIndex: 0,
    slashSelectionMoved: false,
    autonomyFallbackActive: false,
    gitDirty: false,
    lastSlashQuery: '',
    turnStartedAt: null,
    activeToolThrobber: undefined,
    closed: false,
    spinnerInterval: null,
    subscriptionPollTimer: null,
    modelCatalogLoadSeq: 0,
    hostGen: 0,
    modalGen: 0,
    sessionSwitchGen: 0,
    changesLoadSeq: 0,
    mcpLoadSeq: 0,
    finishLoop: null,
    lineChain: Promise.resolve(),
    paletteProbeListener: null,
    paletteProbeRunning: false,
    pasteTrackerState: createBracketedPasteTrackerState(),
    resolvingApprovalIds: new Set(),
    shownApprovalId: undefined,
    shownApprovalAt: 0,
    pendingApprovalScopeConfirm: null,
    pendingPluginPrompts: [],
    pluginStatusItems: new Map(),
    pluginWidgets: new Map(),
  };

  hydrateSessionFolds(state, state.activeSessionId);
  hydrateSessionTranscript(state, state.activeSessionId);
  return state;
}

export function getTuiTheme(s: TuiSessionState): TuiThemePalette {
  return s.deps.getEffectiveTheme(s.themeId, s.probedPalette?.background ? s.probedPalette.mode : undefined);
}

export function getActiveSession(s: TuiSessionState): SessionRecord {
  return s.client.getState().sessions.find((sess) => sess.id === s.activeSessionId) ?? s.deps.initialSession;
}

export function isTurnRunning(s: TuiSessionState): boolean {
  const cur = getActiveSession(s);
  return cur.status === 'running' || cur.status === 'waiting_approval' || Boolean(cur.activeTurnId);
}

export function getCurrentAutonomyLevel(s: TuiSessionState): AutonomyLevel {
  const st = s.client.getState();
  const effectiveMode = s.activeModeOverride ?? st.permissionMode;
  if (s.explicitAutonomyOverride && autonomyLevelToPermissionMode(s.explicitAutonomyOverride) === effectiveMode) {
    return s.explicitAutonomyOverride;
  }
  if (s.activeModeOverride !== undefined) {
    return permissionModeToAutonomyLevel(s.activeModeOverride);
  }
  return st.autonomyLevel ?? permissionModeToAutonomyLevel(effectiveMode);
}

export function hydrateSessionFolds(s: TuiSessionState, sessionId: string): void {
  s.workTreeFocus.resetFolds();
  for (const [key, val] of Object.entries(s.foldStore.loadForSession(sessionId))) {
    if (key.startsWith('fold:')) s.workTreeFocus.setFolded(key.slice(5), val);
    else s.workTreeFocus.setExpanded(key, val);
  }
}

export function persistSessionFolds(s: TuiSessionState, sessionId: string): void {
  const folds: Record<string, boolean> = {};
  for (const id of s.workTreeFocus.getExpandedIds()) folds[id] = true;
  for (const id of s.workTreeFocus.getFoldedIds()) folds[`fold:${id}`] = true;
  for (const id of s.workTreeFocus.getUnfoldedIds()) folds[`fold:${id}`] = false;
  try { s.foldStore.saveForSession(sessionId, folds); } catch { /* ignore */ }
}

/** The running turn's tree, opened in the transcript on its first tool call or spawned agent. */
export function ensureActiveTree(s: TuiSessionState, id: string): TurnTree {
  if (s.activeTree) return s.activeTree;
  // What the assistant wrote before this first call becomes the tree's first row.
  const written = s.activeStreamSegmentId !== null ? s.streamedRawMarkdown : '';
  if (s.activeStreamSegmentId !== null) {
    s.mdStream.flush();
    commitStreamedSegment(s, s.activeStreamSegmentId, '');
    s.activeStreamSegmentId = null;
    s.streamedRawMarkdown = '';
  }
  const tree = createTurnTree(id, s.turnStartedAt ?? Date.now(), getActiveSession(s).model ?? undefined);
  s.activeTree = tree;
  s.transcriptBlocks.push({ kind: 'tree', tree, renderedCount: 0 });
  if (written.trim()) appendTreeProse(tree, 'markdown', written);
  return tree;
}

export function transcriptTrees(s: TuiSessionState): TurnTree[] {
  return s.transcriptBlocks.flatMap((b) => (b.kind === 'tree' ? [b.tree] : []));
}

/** End the running turn's tree. False when the turn used no tools, so its reply is plain transcript text. */
export function finishActiveTree(s: TuiSessionState, outcome: TurnOutcome, content?: string): boolean {
  if (!s.activeTree) return false;
  finishTurnTree(s.activeTree, outcome, Date.now(), content);
  s.activeTree = null;
  // Tree rows count toward the transcript's limit too; the oldest blocks go first.
  let rows = s.transcriptLines.length + transcriptTrees(s).reduce((sum, tree) => sum + tree.painted.lines.length, 0);
  while (rows > MAX_TRANSCRIPT_LINES && s.transcriptBlocks.length > 1) {
    const oldest = s.transcriptBlocks.shift()!;
    if (oldest.kind === 'tree') {
      rows -= oldest.tree.painted.lines.length;
    } else {
      s.transcriptLines.splice(0, oldest.renderedCount);
      rows -= oldest.renderedCount;
    }
  }
  return true;
}

/** The selected look of reply rows, kept so an unchanged screen is made of unchanged rows. */
const selectedRows = new WeakMap<Line, { readonly themeKey: string; readonly line: Line }>();

/**
 * The transcript in order: its text lines, with each turn's painted rows where the turn happened.
 * `cachedWorkTree` gets the rows of it that can be selected.
 */
export function layoutTranscript(s: TuiSessionState, ctx: TurnTreePaintContext): readonly TranscriptRow[] {
  const canSelect = (row: TranscriptRow): row is Line => typeof row !== 'string' && (row[0]?.opens ?? row[0]?.folds) !== undefined;
  if (!s.transcriptBlocks.some((b) => b.kind === 'tree') && !s.transcriptLines.some(canSelect)) {
    s.cachedWorkTree = { lines: [], blocks: [] };
    return s.transcriptLines;
  }
  const rows: TranscriptRow[] = [];
  const treeLines: Line[] = [];
  const treeBlocks: PaintedWorkTreeBlock[] = [];
  let textRow = 0;
  const timesSeen = new Map<string, number>();
  const pushSelectable = (line: Line): void => {
    const source = (line[0]!.opens ?? line[0]!.folds)!.id;
    const nth = (timesSeen.get(source) ?? 0) + 1;
    timesSeen.set(source, nth);
    const block = textRowBlock(line, `${source}:${nth}`, treeLines.length)!;
    let shown = line;
    if (ctx.focus.getFocusedId() === block.id) {
      const known = selectedRows.get(line);
      shown = known?.themeKey === ctx.themeKey
        ? known.line
        : selectTextRow(line, LANE_GLYPHS[detectLaneGlyphMode()].focusBar, getThemeTokens(ctx.theme));
      selectedRows.set(line, { themeKey: ctx.themeKey, line: shown });
    }
    treeBlocks.push(block);
    treeLines.push(shown);
    rows.push(shown);
  };
  const pushText = (count: number): void => {
    for (const end = Math.min(s.transcriptLines.length, textRow + count); textRow < end; textRow += 1) {
      const row = s.transcriptLines[textRow]!;
      if (canSelect(row)) pushSelectable(row);
      else rows.push(row);
    }
  };
  // Lines older than the oldest kept block come first.
  pushText(Math.max(0, s.transcriptLines.length - s.transcriptBlocks.reduce((sum, b) => sum + b.renderedCount, 0)));
  for (const block of s.transcriptBlocks) {
    if (block.kind !== 'tree') {
      pushText(block.renderedCount);
      continue;
    }
    const painted = paintTurnTree(block.tree, ctx);
    for (const b of painted.blocks) {
      treeBlocks.push({ ...b, startRow: b.startRow + treeLines.length, endRow: b.endRow + treeLines.length });
    }
    for (const line of painted.lines) {
      rows.push(line);
      treeLines.push(line);
    }
  }
  s.cachedWorkTree = { lines: treeLines, blocks: treeBlocks };
  return rows;
}

/** Bring a row of `cachedWorkTree` into view, wherever its turn sits in the transcript. */
export function scrollToTreeRow(s: TuiSessionState, row: number): void {
  const line = s.cachedWorkTree.lines[row];
  const frame = s.compositor.getLastFrame();
  if (!line || !frame) return;
  const at = frame.historyLines.indexOf(line);
  // A row that is already on screen stays where it is.
  if (at < 0 || (at >= frame.scrollTop && at < frame.scrollTop + frame.transcriptHeight)) return;
  s.compositor.scrollToHistoryRow(at);
}

/** The lowest row of `cachedWorkTree` that is on screen. */
export function lastVisibleTreeRow(s: TuiSessionState): number | undefined {
  const frame = s.compositor.getLastFrame();
  if (!frame) return undefined;
  const rows = new Map(s.cachedWorkTree.lines.map((line, i) => [line, i]));
  for (let at = Math.min(frame.historyLines.length, frame.scrollTop + frame.transcriptHeight) - 1; at >= Math.max(0, frame.scrollTop); at -= 1) {
    const row = rows.get(frame.historyLines[at]!);
    if (row !== undefined) return row;
  }
  return undefined;
}

/** Which row of `cachedWorkTree` is at a transcript row, or -1. */
export function treeRowAt(s: TuiSessionState, historyRow: number): number {
  const line = s.compositor.getLastFrame()?.historyLines[historyRow];
  return line ? s.cachedWorkTree.lines.indexOf(line) : -1;
}

/** The row of a turn's work under a transcript row, if there is one there. */
export function treeBlockAt(s: TuiSessionState, historyRow: number): PaintedWorkTreeBlock | undefined {
  const row = treeRowAt(s, historyRow);
  return row < 0 ? undefined : s.cachedWorkTree.blocks.find((b) => row >= b.startRow && row <= b.endRow);
}

/** A tool call's row, with images in what it returned named instead of printed. */
export function readableBead(
  tool: ToolActivitySummary,
  lane: string,
  from?: { readonly sessionId: string; readonly turnId: string },
): ReturnType<typeof toolBead> {
  return toolBead({
    ...tool,
    detail: replaceInlineDataImages(tool.detail ?? '', tool.label),
    error: replaceInlineDataImages(tool.error ?? '', tool.label),
  }, lane, from);
}

/** What is going on right now, for the line above the composer. */
export function describeRunning(s: TuiSessionState): string {
  const agents = s.childSessionLanes.size;
  const calls = s.activeTools.size;
  if (calls === 0 && agents === 0) return s.activeToolThrobber ? `Running ${s.activeToolThrobber}` : 'Thinking…';
  return [
    calls > 0 ? `${calls} running` : 'Thinking…',
    agents > 0 ? `${agents} agent${agents === 1 ? '' : 's'}` : undefined,
  ].filter(Boolean).join(' · ');
}

export function clearLaneTools(s: TuiSessionState, lane: string): void {
  for (const [callId, info] of s.activeTools) {
    if (info.lane === lane) {
      s.activeTools.delete(callId);
    }
  }
}

export function pushRenderedLines(s: TuiSessionState, raw: string, isError = false, allowOsc8 = false): string[] {
  const theme = getTuiTheme(s);
  // Strip untrusted OSC 8 hyperlinks by default (preventing `!cmd` / plugin / external output
  // from injecting spoofed clickable hyperlinks); preserve validated OSC 8 only for trusted markdown renders.
  const normalized = (allowOsc8 ? sanitizeTranscriptAnsi(raw) : stripDangerousAnsi(raw)).replace(/\r\n?/g, '\n');
  const pieces = normalized.split('\n');
  if (pieces.length > 1 && pieces[pieces.length - 1] === '') pieces.pop();
  return pieces.map((piece) => (isError ? ansiWrap(theme.danger, piece) : piece));
}

function markdownTranscriptRows(s: TuiSessionState, rows: readonly MarkdownRow[]): TranscriptRow[] {
  const cols = s.getSize().cols;
  return rows.flatMap((row) => (row.table || row.opens || row.code ? [markdownToTranscriptRow(row, cols)] : pushRenderedLines(s, row.text, false, true)));
}

function renderMarkdownBlock(s: TuiSessionState, source: string): TranscriptRow[] {
  const rows = renderMarkdownRows(source, getTuiTheme(s), Math.max(40, s.getSize().cols - 4), {
    syntaxHighlighter: s.syntaxHighlighter,
    inlineImages: false,
    isCodeOpen: (id) => s.workTreeFocus.getExpandedIds().has(id),
    terminalBg: () => s.probedPalette?.background,
  });
  if (rows.length > 1 && rows.at(-1)!.text === '') rows.pop();
  return markdownTranscriptRows(s, rows);
}

export function pruneTranscriptOverflow(s: TuiSessionState): void {
  if (s.transcriptLines.length > MAX_TRANSCRIPT_LINES) {
    let excess = s.transcriptLines.length - MAX_TRANSCRIPT_LINES;
    s.transcriptLines.splice(0, excess);
    while (excess > 0 && s.transcriptBlocks.length > 0) {
      const oldest = s.transcriptBlocks[0]!;
      const count = oldest.kind === 'lines' ? oldest.lines.length : oldest.renderedCount;
      if (count <= excess && s.transcriptBlocks.length > 1) {
        s.transcriptBlocks.shift();
        excess -= count;
      } else if (oldest.kind === 'lines') {
        const remaining = oldest.lines.slice(excess);
        s.transcriptBlocks[0] = { ...oldest, lines: remaining, renderedCount: remaining.length };
        excess = 0;
      } else {
        const remainingCount = Math.max(0, count - excess);
        const materialized = s.transcriptLines.slice(0, remainingCount);
        s.transcriptBlocks[0] = { kind: 'lines', lines: materialized, renderedCount: materialized.length };
        excess = 0;
      }
    }
  }
  if (s.transcriptBlocks.length > MAX_TRANSCRIPT_LINES) {
    s.transcriptBlocks.splice(0, s.transcriptBlocks.length - MAX_TRANSCRIPT_LINES);
  }
  // The running turn is never the history that gets dropped.
  const live = s.activeTree;
  if (live && !s.transcriptBlocks.some((b) => b.kind === 'tree' && b.tree === live)) {
    s.transcriptBlocks.unshift({ kind: 'tree', tree: live, renderedCount: 0 });
  }
}

export function rebuildTranscriptLines(s: TuiSessionState): void {
  s.transcriptLines.length = 0;
  for (const blk of s.transcriptBlocks) {
    if (blk.kind === 'lines') {
      blk.renderedCount = blk.lines.length;
      s.transcriptLines.push(...blk.lines);
    } else if (blk.kind === 'markdown') {
      const renderedLines = renderMarkdownBlock(s, blk.source);
      blk.renderedCount = renderedLines.length;
      s.transcriptLines.push(...renderedLines);
    }
  }
  pruneTranscriptOverflow(s);
}

export function appendTextToTranscript(
  s: TuiSessionState,
  raw: string,
  isError = false,
  streamSegmentId?: number,
  allowOsc8 = false,
): void {
  const lines = pushRenderedLines(s, raw, isError, allowOsc8);
  s.transcriptBlocks.push({
    kind: 'lines',
    lines,
    renderedCount: lines.length,
    ...(streamSegmentId !== undefined ? { streamSegmentId } : {}),
  });
  s.transcriptLines.push(...lines);
  pruneTranscriptOverflow(s);
}

/** Add rows of the reply being streamed; its whole text replaces them when it ends. */
export function appendStreamedRows(s: TuiSessionState, rows: readonly MarkdownRow[], streamSegmentId: number): void {
  if (rows.length === 0) return;
  const lines = markdownTranscriptRows(s, rows);
  s.transcriptBlocks.push({ kind: 'lines', lines, renderedCount: lines.length, streamSegmentId });
  s.transcriptLines.push(...lines);
  pruneTranscriptOverflow(s);
}

/** Draw what has arrived of the running reply again, for a terminal that changed size under it. */
export function redrawStreamedReply(s: TuiSessionState): void {
  const segId = s.activeStreamSegmentId;
  if (segId === null) return;
  const at = s.transcriptBlocks.findIndex((b) => b.streamSegmentId === segId);
  if (at < 0) return;
  s.mdStream.reset();
  const lines = markdownTranscriptRows(s, s.mdStream.pushRows(s.streamedRawMarkdown));
  const kept = s.transcriptBlocks.filter((b) => b.streamSegmentId !== segId);
  kept.splice(at, 0, { kind: 'lines', lines, renderedCount: lines.length, streamSegmentId: segId });
  s.transcriptBlocks.length = 0;
  for (const block of kept) s.transcriptBlocks.push(block);
}

/** Replace ONLY the blocks tagged with `segId` in-place so `[usage: ...]` and other non-stream blocks are preserved. */
export function commitStreamedSegment(s: TuiSessionState, segId: number, markdownSource: string): void {
  const firstIdx = s.transcriptBlocks.findIndex((b) => b.streamSegmentId === segId);
  const kept = s.transcriptBlocks.filter((b) => b.streamSegmentId !== segId);
  s.transcriptBlocks.length = 0;
  s.transcriptBlocks.push(...kept);
  if (markdownSource.length > 0) {
    const insertAt = firstIdx >= 0 ? Math.min(firstIdx, s.transcriptBlocks.length) : s.transcriptBlocks.length;
    s.transcriptBlocks.splice(insertAt, 0, { kind: 'markdown', source: markdownSource, renderedCount: 0 });
  }
  rebuildTranscriptLines(s);
}

export function appendMarkdownBlock(s: TuiSessionState, markdownSource: string): void {
  const lines = renderMarkdownBlock(s, markdownSource);
  s.transcriptBlocks.push({ kind: 'markdown', source: markdownSource, renderedCount: lines.length });
  s.transcriptLines.push(...lines);
  pruneTranscriptOverflow(s);
}

export function appendStyledLines(s: TuiSessionState, raw: string, styleLine: (line: string) => string): void {
  const clean = stripAllAnsi(raw).replace(/\r\n?/g, '\n');
  const lines = clean.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const styled = lines.map(styleLine);
  s.transcriptBlocks.push({ kind: 'lines', lines: styled, renderedCount: styled.length });
  s.transcriptLines.push(...styled);
  pruneTranscriptOverflow(s);
}

export function resetMidStreamBuffers(s: TuiSessionState): void {
  clearLaneTools(s, 'spine');
  s.thinkingPartialLine = '';
  s.turnHadAnyStreamedDelta = false;
  s.turnActive = false;
  s.turnStartedAt = null;
  s.activeToolThrobber = undefined;
  s.pendingTurnUsage = null;
  s.activeStreamSegmentId = null;
  s.streamedRawMarkdown = '';
  s.activeTools.clear();
  s.activeTree = null;
  s.childSessionLanes.clear();
  s.deltaDedup.reset();
  s.mdStream.reset();
}

export function hydrateSessionTranscript(s: TuiSessionState, sessionId: string): void {
  s.workTreeFocus.leaveFocus();
  s.selection.clear();
  s.kbSelCursor = null;
  s.transcriptBlocks.length = 0;
  s.transcriptLines.length = 0;
  s.activeTree = null;
  const initialMessages = s.client.getState().messagesBySession[sessionId] ?? [];
  const theme = getTuiTheme(s);
  const { cols } = s.getSize();
  for (const m of initialMessages) {
    if (m.role === 'user') {
      const cardLines = renderUserMessageCard(m.content, cols, theme, s.deps.noColor);
      for (const l of cardLines) appendTextToTranscript(s, l);
    } else if (m.role === 'assistant' && m.tools && m.tools.length > 0) {
      const tree = createTurnTree(m.turnId ?? m.id, m.createdAt);
      s.transcriptBlocks.push({ kind: 'tree', tree, renderedCount: 0 });
      for (const tool of m.tools) {
        putTreeEvent(tree, readableBead(tool, 'spine', m.turnId ? { sessionId, turnId: m.turnId } : undefined));
      }
      if (m.deliveryState === 'streaming') {
        // Still running: later events carry on in this tree.
        if (m.content) appendTreeProse(tree, 'markdown', m.content);
        s.activeTree = tree;
        for (const tool of m.tools) {
          if (tool.status !== 'running') continue;
          s.activeTools.set(tool.callId, {
            toolName: tool.toolName,
            label: tool.label,
            lane: 'spine',
            startedAt: tool.startedAt,
          });
        }
      } else {
        const outcome = m.deliveryState === 'failed' || m.deliveryState === 'cancelled' ? m.deliveryState : 'completed';
        finishTurnTree(tree, outcome, m.updatedAt, m.content);
        appendTextToTranscript(s, '');
      }
    } else if (m.role === 'assistant' && m.content) {
      appendMarkdownBlock(s, m.content);
      appendTextToTranscript(s, '');
    }
  }
  if (s.pendingPluginPrompts.length > 0) {
    appendTextToTranscript(s, formatPluginPromptLines(s.pendingPluginPrompts[0]!));
  }
}
