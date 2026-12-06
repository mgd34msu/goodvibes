/**
 * @goodvibes/engine/terminal-shell
 *
 * Shared terminal-shell plumbing for GoodVibes daemon front-ends. This is the
 * single home for the runtime wiring that two front-ends must keep identical:
 * gateway verb-group composition, terminal enter/restore sequencing,
 * render-tick coalescing, the `cluster` command family and its daemon-target
 * convention, and the terminal output guard. Each capability is a thin,
 * dependency-injected wrapper so a front-end's composition root becomes a
 * few named calls into this package instead of a hand-maintained copy that
 * drifts.
 *
 * The CLI argument surface is a generic engine (cli-parser-engine.ts) over a
 * declarative catalog contract (cli-catalog-types.ts): a daemon-shaped
 * front-end and a terminal-shaped one need different command vocabularies,
 * different commands, different flags, different unknown-token policy, over
 * the SAME token/value/arity/refusal mechanics. `parseGoodVibesCli` is that
 * engine driven by this package's own catalog instance
 * (cli-command-catalog.ts, exported as `GOODVIBES_CLI_CATALOG`) plus its
 * supporting modules (redaction, config overrides, endpoint resolution,
 * feature-flag overrides). A different vocabulary is a different catalog
 * against the same engine, not a forked parser.
 *
 * The startup reachability notice lives in the platform core instead
 * (`@goodvibes/engine/platform/platform/runtime`, the `operations` namespace):
 * platform-side code needs it too, and the platform cannot import this package.
 *
 * Alongside the wiring sits the terminal IDIOM: the arithmetic and policy a
 * character-cell surface needs before it can draw anything, capability
 * probing and color downsampling, shell/split/overlay geometry, display-width
 * text fitting, escape-sequence sanitization of untrusted content, and the
 * key-semantics and list-filter conventions two terminal front-ends must
 * answer identically or feel like different products. None of it is
 * front-end-specific; all of it is meaningless outside a terminal, which is
 * why it lives here rather than in the platform core.
 *
 * See ./conformance for the descriptor/handler gate, ./terminal-output-guard
 * for guard installation, and ./terminal-write and ./ansi-sanitize for the
 * renderer's small write and hyperlink helpers. Importing those helpers here
 * would load the gateway/fleet graph on the renderer's startup path.
 */
export { createHerdrSessionReporter, type HerdrSessionReporter, type HerdrSessionReporterOptions,
  type HerdrSessionUpdate, type HerdrReporterEnvironment, type HerdrTransportContext } from './herdr-session-reporter.js';
export { readProcessOutput, PROCESS_OUTPUT_READING_LIMITS, type ProcessOutputEvidence, type ProcessOutputEvidenceLine, type ProcessOutputReading } from './process-output-reading.js';
export { processOutputError } from './batteries/process-output.js';

export {
  attachWsOnlyGatewayVerbHandlers,
  type GatewayVerbGroupDeps,
  type ProcessRegistryDeps,
  type ArchivableProcessRegistry,
} from './gateway-verbs.js';

export {
  TERMINAL_ESCAPES,
  buildOsc7577ResumeSequence,
  buildOsc7577ClearSequence,
  createTerminalLifecycle,
  ignoreGoneTerminalWrites,
  type TerminalEscapes,
  type TerminalSequenceSet,
  type TerminalLifecycleDeps,
  type TerminalLifecycle,
} from './terminal-lifecycle.js';
export {
  renderMermaidAscii,
  renderMermaidBlock,
  type MermaidRenderResult,
} from './renderer/mermaid.js';

export {
  resolveEditorCommand,
  defaultEditorSpawn,
  withEditorTerminal,
  suspendForEditor,
  resumeAfterEditor,
  makeFileEditorOpener,
  type EditorSpawn,
  type EditorSpawnResult,
  type EditorCommand,
  type EditorInputStream,
  type EditorTerminalDeps,
  type FileEditorOpenerDeps,
  type FileEditorOpener,
} from './external-editor.js';

export {
  installTerminalExitGuards,
  type TerminalExitGuardOptions,
  type TerminalStartupSteps,
  type TerminalExitGuards,
} from './terminal-exit-guards.js';

export {
  createRenderScheduler,
  type RenderScheduler,
} from './render-scheduler.js';

export {
  findMethodsMissingHandlers,
  assertEveryDescriptorHasHandler,
  type GatewayCatalogConformanceView,
  type ConformanceOptions,
} from './conformance.js';

export {
  CLUSTER_SUBCOMMANDS,
  describeIrreversibleClusterCommand,
  isClusterSubcommand,
  parseClusterCommand,
  runClusterCommand,
  type ClusterSubcommand,
  type ParsedClusterCommand,
  type ClusterCommandResult,
  type RunClusterCommandInput,
} from './cluster-commands.js';

export {
  describeAge,
  renderStatus,
  renderNodes,
  renderCreated,
  renderJoined,
  renderForgotten,
  renderDiscovered,
  clipboardEscapeSequence,
  renderJoinKey,
  renderRotated,
  renderJoinKeyQr,
  renderFailure,
  type JoinKeyRendering,
} from './cluster-render.js';

export {
  extractOperatorToken,
  resolveLocalDaemonTarget,
  resolveRemoteDaemonTarget,
  callDaemonVerb,
  DAEMON_FAILURE_CODES,
  type DaemonCallInit,
  type DaemonFailure,
  type DaemonFailureCode,
  type RemoteDaemonTarget,
  type RemoteTargetFlags,
  type RemoteTargetResolution,
  type ResolveRemoteTargetInput,
  type ResolveLocalTargetInput,
  type DaemonFetch,
  type DaemonVerbOutcome,
} from './cluster-remote-daemon-target.js';
export { callDaemonMethod, callDaemonRoute, rawReplyReader, type DaemonReplyEnvelope } from './raw-reply-route.js';

export type {
  GoodVibesCliCommand,
  GoodVibesCliOutputFormat,
  CliCommandOutput,
  GoodVibesCliFlags,
  GoodVibesCliParseResult,
  CliCommandRuntime,
} from './cli-types.js';

export {
  type CliFlagKind,
  type CliFlagValue,
  type CommandFlagSpec,
  type CommandOptionSpec,
  type CommandSpec,
  type RejectedFlagSpec,
  type CliCatalog,
  type EngineParseResult,
  catalogFlagArity,
  catalogCommandSpec,
  resolveCatalogCommand,
  catalogFlagsForCommand,
  findCatalogFlagArityConflicts,
} from './cli-catalog-types.js';

export { parseWithCatalog } from './cli-parser-engine.js';

export {
  GOODVIBES_CLI_CATALOG,
  inferProviderFromModel,
  type GoodVibesCliFlagField,
} from './cli-command-catalog.js';

export { parseGoodVibesCli, createCliFlagParser } from './cli-parser.js';

export {
  REDACTED_VALUE,
  isSensitiveConfigPath,
  isRedactedValue,
  redactConfig,
  prepareConfigRedaction,
  redactText,
  collectSensitiveConfigValues,
  redactSerializedSecrets,
  type RedactedConfigResult,
  type PreparedConfigRedaction,
} from '@goodvibes/engine/platform/platform/support/config-redaction';

export { retainCliConfig } from '@goodvibes/engine/platform/platform/support/service-posture';

export {
  RUNTIME_ENDPOINT_DEFAULT_PORTS,
  RUNTIME_ENDPOINT_CONFIG_KEYS,
  formatRuntimeEndpointBinding,
  hostModeForHostname,
  resolveRuntimeEndpointBinding,
  type RuntimeEndpointId,
  type RuntimeHostMode,
  type RuntimeEndpointBinding,
} from '@goodvibes/engine/platform/platform/support/service-posture';

export {
  FEATURE_SETTINGS_BY_ID,
  getFeatureSetting,
  getConfigSchemaSetting,
  isFeatureDefaultEnabled,
  featuresForEnablementKey,
  isFeatureValueEnabled,
  isFeatureConfigEnabled,
  featureEnablementWrite,
  type FeatureEnablementWrite,
} from './cli-feature-settings.js';

export {
  parseConfigValueText,
  applyRuntimeConfigDefault,
  applyTerminalRuntimeConfigDefaults,
  applyConfiguredHitlMode,
  applyRuntimeConfigValue,
  applyRuntimeConfigOverrides,
  applyRuntimeFeatureFlagOverrides,
  applyRuntimeEndpointFlagOverrides,
  applyRuntimeCommandEndpointFlagOverrides,
} from './cli-config-overrides.js';

export {
  allowTerminalWrite,
  installTerminalOutputGuard,
  installFullScreenTerminalOutputGuard,
  type TerminalOutputInterceptSource,
  type TerminalOutputIntercept,
  type TerminalOutputGuard,
  type TerminalOutputGuardOptions,
  type FullScreenTerminalOutputGuardOptions,
} from './terminal-output-guard.js';

export {
  classifyBindPosture,
  isLoopbackHost,
  isNetworkFacing,
  resolveWebSurfaceExposure,
  type BindPosture,
  type BindPostureKind,
} from '@goodvibes/engine/platform/platform/support/service-posture';

export {
  SYNC_BEGIN,
  SYNC_END,
  downsampleColor,
  nearestAnsi16Fg,
  nearestAnsi256,
  probeTermCaps,
  wrapSynced,
  type ColorCapability,
  type TermColorCaps,
} from './term-caps.js';

export { stripDangerousAnsi, safeTerminalLink } from './ansi-sanitize.js';

export {
  createShellLayout,
  createSplitPaneLayout,
  type Rect,
  type ShellLayout,
  type ShellLayoutRequest,
  type SplitPaneLayout,
} from './layout-engine.js';

export {
  getSurfaceContentRows,
  getTrackedVisibleWindow,
  getVisibleWindow,
  sliceVisibleWindow,
  type SurfaceViewportRequest,
  type VisibleWindow,
} from './surface-layout.js';

export {
  getOverlayContentBudget,
  getOverlayMaxWidth,
  getOverlaySurfaceMetrics,
  getOverlayWidthClass,
  getStableOverlayContentRows,
  type OverlaySurfaceMetrics,
  type OverlaySurfaceMetricsOptions,
  type OverlayViewportBudgetOptions,
  type OverlayWidthClass,
} from './overlay-viewport.js';

export { computePromptContentWidth } from './prompt-content-width.js';

export {
  isTextBackspace,
  isTextForwardDelete,
} from './delete-key-policy.js';

export {
  POPULAR_PROVIDERS,
  filterProviders,
  groupProviders,
} from './model-picker-provider-filter.js';

export { BookmarkModal } from './bookmark-modal.js';

export {
  startMcpConfigAutoReload,
  type McpRuntimeReloadHandle,
  type McpRuntimeReloadOptions,
} from './mcp-runtime-reload.js';

export { TRANSCRIPT_LAYOUT } from './transcript-layout.js';

export { InfiniteBuffer } from './conversation-history.js';

export {
  FOLDED_SHORT_CONTENT_CHARS,
  FOLD_PREVIEW_MIN_COLS,
  foldedToolResult,
  foldPreviewText,
  trailingBlankAfterRow,
} from './conversation-fold-policy.js';

export {
  SelectionManager,
  type SelectionPoint,
} from './text-selection.js';

export {
  createBottomBarLine,
  writeBottomBarText,
  type BottomBarStyle,
} from './bottom-bar.js';

export {
  drawTreeRails,
  treeBranchCol,
  treeContentCol,
  treeIndentCols,
  treeTextCol,
  writeTreeStatusMarker,
} from './conversation-tree.js';
export {
  LANGUAGE_SERVER_INSTALL_USAGE,
  languageServerInstallLines,
  runLanguageServerInstall,
  type LanguageServerInstallDeps,
} from './language-server-install.js';
export { noSandboxStartupLine } from './no-sandbox-notice.js';
export {
  admitInstalledDataWriterOrExplain,
  type InstalledClientDataOptions,
  type InstalledDataWriter,
  type InstalledDataWriterAdmission,
} from './native-data-writer.js';
export {
  createSessionCapabilitySlots,
  type SessionCapabilitySlots,
} from './session-capability-slots.js';
export {
  attachInteractiveSshTools,
  createInlineImageEmitter,
  type InteractiveSshAttachHandle,
  type InteractiveSshAttachOptions,
  type InlineImageConversationSource,
  type InlineImageEmitterOptions,
} from './interactive-session-helpers.js';
export {
  createLoginCommand,
  type LoginCommandContext,
} from './login-command.js';
export {
  PS_SUBCOMMANDS,
  PS_COMMAND_OPTIONS,
  formatProcessOrigin,
  resolveJobIdPrefix,
  isTerminalProcessState,
  isOrphanedProcessNode,
  isHungProcessNode,
  parseDurationMs,
  runPsCli,
  type PsSubcommand,
  type PsSnapshotResponse,
  type PsArchivedListResponse,
  type PsStopResponse,
  type PsCleanMatchedItem,
  type PsCleanResponse,
  type PsDaemonInvoke,
  type PsCliInput,
  type ResolveJobIdResult,
} from './ps-cli.js';
