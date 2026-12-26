export { runCli } from './cli/runner.ts';
export { tryInvokePluginSlashCommand, type CliRunOptions } from './cli/cmd-mcp.ts';

export {
  CLI_VERSION,
  createInlineLineCompleter,
  parseCliArgs,
  parseDurationMs,
  type CliCommand,
  type ParsedCliArgs,
} from './cli-args.ts';
export {
  bootstrapDaemonConnection,
  createLiveSshPolicyEvaluator,
  createSshToolAuthorizer,
  extractCommandFromParams,
  extractTargetPathsFromParams,
  handleRelayCommand,
  loadPersistedPolicyState,
  validatePolicyLists,
  type PersistedPolicyState,
  type RelayServerHostHandle,
} from './cli-daemon-bootstrap.ts';
export {
  classifyTurnFailureStopReason,
  sanitizeStreamJsonEnvelope,
} from './cli-headless.ts';
export { repinMcpServerOffline } from './cli-mcp-commands.ts';
export {
  buildSlashCommandMap,
  CORE_SLASH_COMMANDS,
  createBuiltinSlashCommands,
  defineCommand,
  PARAMETERIZED_SLASH_COMMANDS,
  redactCommandLineForHistory,
  type SlashCommandContext,
  type SlashCommandDef,
} from './commands.ts';
export {
  exitCodeForStopReason,
  HEADLESS_SCHEMA_VERSION,
  NativeConversationIntakeJournal,
  NativeIntakeJournalError,
  validateIntakeBinding,
  type HeadlessStopReason,
  type IntakeBinding,
  type NativeIntakeJournalRecord,
  type NativeIntakeStatusReport,
} from './intake-journal.ts';
export {
  buildSshSpawnArgv,
  buildSshToolShimRemoteCommand,
  parseSshTarget,
  posixSingleQuote,
  PYTHON_SSH_TOOL_SHIM,
  sanitizeRemoteEnv,
  SshToolShimClient,
  validatePtyOpenOptions,
  type ParsedSshTarget,
} from './ssh-remote.ts';
export { generateServiceConfig } from './subcommands.ts';
export {
  CURSOR_MARKER,
  extractCursorMarkerPosition,
  InlineViewportRenderer,
  sanitizeTerminalPlainText,
} from './tui/accessible.ts';
export {
  composeLayers,
  createEmptyCell,
  DiffEngine,
  dimGrid,
  probeTermCaps,
  stampLayer,
  stringToLine,
  TerminalBuffer,
  type Cell,
  type Line,
  type SurfaceLayer,
  type TerminalCapabilities,
} from './tui/cell-grid.ts';
export {
  ComposerBuffer,
  createPasteBurstGuard,
  openExternalEditor,
  trackPasteFloodGuard,
  wordWrapLine,
} from './tui/composer.ts';
export {
  buildScreenFrame,
  diffFramesToAnsi,
  TerminalInputDecoder,
  TuiCompositor,
} from './tui/compositor.ts';
export {
  detectInlineImageProtocol,
  emitToolResultImages,
  encodeITerm2Image,
  encodeKittyGraphics,
  renderInlineImage,
} from './tui/inline-images.ts';
export {
  formatKeyCombo,
  KeybindingsManager,
  KillRing,
  normalizeKeyCombo,
  parseKeyText,
  wordBoundaryBack,
  wordBoundaryForward,
} from './tui/keybindings.ts';
export { renderMermaidBlock } from './tui/mermaid.ts';
export {
  buildBookmarksModal,
  buildChangesModal,
  buildCompactionModal,
  buildContextInspectorModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
  buildOnboardingWizardModal,
  buildSteerMessageFromReviewComments,
  buildSurfaceModalLayer,
  filterBookmarks,
  groupModelCatalog,
} from './tui/modals.ts';
export {
  filterPickerItems,
  fuzzyScore,
  type PickerItem,
} from './tui/palette.ts';
export {
  buildOscPaletteProbeBatch,
  classifyLuminance,
  OscPaletteFilter,
  parseOscColorToHex,
  probeTerminalPalette,
  sweepPaletteReplies,
} from './tui/palette-probe.ts';
export {
  renderAgentCockpitPane,
  renderApprovalCard,
  renderMarkdownAnsi,
  renderQueuedTray,
  renderStatusBar,
  renderToolCard,
  StreamingMarkdownRenderer,
} from './tui/renderer.ts';
export {
  BookmarkStore,
  clipboardWritePrograms,
  copyToClipboard,
  createTerminalLifecycle,
  detectImageMimeFromBytes,
  encodeOsc52Copy,
  SelectionManager,
} from './tui/selection-clipboard.ts';
export { computeSemanticDiff, formatSemanticDiffChip } from './tui/semantic-diff.ts';
export { runFullScreenTuiSession } from './tui/session-loop.ts';
export {
  ART_LINES,
  buildSplashLines,
  interpolateHexRgb,
  renderSplashAnsi,
  SPLASH_GRADIENT,
} from './tui/splash.ts';
export {
  highlightCodeLinesRegex,
  roleLinesToCells,
  SyntaxHighlighter,
  syntaxRoleStyle,
  TreeSitterService,
} from './tui/syntax-highlighter.ts';
export {
  getAllTuiThemes,
  isLightTuiTheme,
  loadCustomTuiThemes,
  resolveTuiTheme,
  TUI_THEME_IDS,
} from './tui/themes.ts';
export { getDisplayWidth, stripAnsi, truncateDisplay, wrapAnsiLine } from './tui/width.ts';
export {
  detectLaneGlyphMode,
  gutterWidthForSlots,
  layoutLaneGraph,
  paintWorkTree,
  WorkTreeFocusController,
  WorkTreeFoldStore,
} from './tui/work-tree.ts';
export {
  completeAtFileCandidates,
  expandAtFileMentions,
} from './tui-helpers.ts';
export { loadCliHistory, saveCliHistory } from './prompt-history.ts';
