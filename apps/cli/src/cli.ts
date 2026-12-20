import { mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface, emitKeypressEvents } from 'node:readline';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  AUTONOMY_LEVELS,
  autonomyLevelToPermissionMode,
  DRIVER_IDS,
  PERMISSION_MODES,
  permissionModeToAutonomyLevel,
  REASONING_EFFORTS,
  type AutonomyLevel,
  type DriverId,
  type FleetNodeRecord,
  type PermissionMode,
  type ReasoningEffort,
  type SessionRecord,
  type ShellSnapshot,
} from '@goodvibes/contracts';
import { resolveGoodVibesV4Home, type DaemonOptions, type RunningDaemon } from '@goodvibes/daemon';
import { BUILTIN_PROVIDERS } from '@goodvibes/driver-native';
import { archiveLegacyV3ToSubdir, importFromV3 } from '@goodvibes/import-v3';
import {
  acquireHomeSingleWriterLock,
  EventSink,
  HomeLockBusyError,
  HomeLockUnavailableError,
  type HeldHomeLock,
} from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import { runContained, type ContainedProcessHandle } from '@goodvibes/sandbox';
import {
  CLI_VERSION,
  createInlineLineCompleter,
  emitUsageError,
  formatCliHelpText,
  formatHostForUrl,
  generateShellCompletion,
  parseCliArgs,
  parseDurationMs,
  type CliCommand,
  type ParsedCliArgs,
} from './cli-args.ts';
import {
  bootstrapDaemonConnection,
  createLiveSshPolicyEvaluator,
  createSshToolAuthorizer,
  extractCommandFromParams,
  extractTargetPathsFromParams,
  handleDaemonOrWebCommand,
  handleRelayCommand,
  invokeOneShotDaemonRpc,
  isDisallowedSshDriverSetting,
  loadPersistedPolicyState,
  readLiveDiscovery,
  validatePolicyLists,
  withDaemonRpcSession,
  type PersistedPolicyState,
  type RelayServerHostHandle,
} from './cli-daemon-bootstrap.ts';
import {
  classifyTurnFailureStopReason,
  executeHeadlessRun,
  prepareHeadlessIntakeAndPrompt,
  reconcileHeadlessIntakeResume,
  sanitizeStreamJsonEnvelope,
} from './cli-headless.ts';
import {
  handleAcpCommand,
  handleDaemonManagementCommand,
  handleDoctorCommand,
} from './cli-management-commands.ts';
import {
  handleMcpRepinCommand,
  handleMcpServeCommand,
  handleMcpSubcommand,
  repinMcpServerOffline,
} from './cli-mcp-commands.ts';
import {
  buildSlashCommandMap,
  CORE_SLASH_COMMANDS,
  createBuiltinSlashCommands,
  defineCommand,
  executeWriteQuit,
  PARAMETERIZED_SLASH_COMMANDS,
  redactCommandLineForHistory,
  type SlashCommandContext,
  type SlashCommandDef,
  type WorkspaceModalKind,
  type WorkspaceModalOptions,
} from './commands.ts';
import {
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
import { handlePluginSubcommand } from './plugin-command.ts';
import { CliMultiHostController, createSwitchableGoodVibesClient } from './cli-hosts.ts';
import {
  buildSshSpawnArgv,
  buildSshToolShimRemoteCommand,
  installSshToolOverrides,
  parseSshTarget,
  posixSingleQuote,
  PYTHON_SSH_TOOL_SHIM,
  sanitizeRemoteEnv,
  SshToolShimClient,
  validatePtyOpenOptions,
  type ParsedSshTarget,
} from './ssh-remote.ts';
import {
  formatPluginNotifyLine,
  formatPluginPromptLines,
  parsePluginNotifyEvent,
  parsePluginPromptAnswer,
  parsePluginPromptEvent,
  type ParsedPluginPromptEvent,
} from './plugin-ui-events.ts';
import { StreamingDeltaDeduplicator } from './stream-dedup.ts';
import { generateServiceConfig, handleExtendedSubcommand, handleServiceSubcommand } from './subcommands.ts';
import {
  CURSOR_MARKER,
  extractCursorMarkerPosition,
  InlineViewportRenderer,
  sanitizeTerminalPlainText,
} from './tui/accessible.ts';
import { sanitizeDisplayText, stripAllAnsi, stripDangerousAnsi } from './tui/ansi-sanitize.ts';
import {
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
import { ComposerBuffer, createPasteBurstGuard, openExternalEditor, trackPasteFloodGuard, wordWrapLine } from './tui/composer.ts';
import { buildScreenFrame, diffFramesToAnsi, TerminalInputDecoder, TuiCompositor } from './tui/compositor.ts';
import {
  detectInlineImageProtocol,
  emitToolResultImages,
  encodeITerm2Image,
  encodeKittyGraphics,
  renderInlineImage,
  type InlineImagePayload,
} from './tui/inline-images.ts';
import {
  formatKeyCombo,
  KeybindingsManager,
  KillRing,
  normalizeKeyCombo,
  parseKeyText,
  wordBoundaryBack,
  wordBoundaryForward,
} from './tui/keybindings.ts';
import { renderMermaidBlock } from './tui/mermaid.ts';
import {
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
import { filterPickerItems, fuzzyScore, runInteractivePicker, type PickerItem } from './tui/palette.ts';
import {
  buildOscPaletteProbeBatch,
  classifyLuminance,
  OscPaletteFilter,
  parseOscColorToHex,
  probeTerminalPalette,
  sweepPaletteReplies,
} from './tui/palette-probe.ts';
import {
  renderAgentCockpitPane,
  renderApprovalCard,
  renderMarkdownAnsi,
  renderQueuedTray,
  renderStatusBar,
  renderToolCard,
  StreamingMarkdownRenderer,
} from './tui/renderer.ts';
import {
  BookmarkStore,
  clipboardWritePrograms,
  copyToClipboard,
  createTerminalLifecycle,
  detectImageMimeFromBytes,
  encodeOsc52Copy,
  SelectionManager,
} from './tui/selection-clipboard.ts';
import { computeSemanticDiff, formatSemanticDiffChip } from './tui/semantic-diff.ts';
import { runFullScreenTuiSession } from './tui/session-loop.ts';
import { ART_LINES, buildSplashLines, interpolateHexRgb, renderSplashAnsi, SPLASH_GRADIENT } from './tui/splash.ts';
import {
  highlightCodeLinesRegex,
  roleLinesToCells,
  SyntaxHighlighter,
  syntaxRoleStyle,
  TreeSitterService,
} from './tui/syntax-highlighter.ts';
import { getAllTuiThemes, isLightTuiTheme, loadCustomTuiThemes, resolveTuiTheme, TUI_THEME_IDS } from './tui/themes.ts';
import { getDisplayWidth, stripAnsi, truncateDisplay, wrapAnsiLine } from './tui/width.ts';
import {
  detectLaneGlyphMode,
  gutterWidthForSlots,
  layoutLaneGraph,
  paintWorkTree,
  WorkTreeFocusController,
  WorkTreeFoldStore,
} from './tui/work-tree.ts';
import {
  completeAtFileCandidates,
  expandAtFileMentions,
  loadCliHistory,
  saveCliHistory,
} from './tui-helpers.ts';

export {
  ART_LINES,
  BookmarkStore,
  buildBookmarksModal,
  buildChangesModal,
  buildCompactionModal,
  buildContextInspectorModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
  buildOnboardingWizardModal,
  buildOscPaletteProbeBatch,
  buildScreenFrame,
  buildSlashCommandMap,
  buildSplashLines,
  buildSshSpawnArgv,
  buildSshToolShimRemoteCommand,
  buildSteerMessageFromReviewComments,
  buildSurfaceModalLayer,
  classifyLuminance,
  clipboardWritePrograms,
  completeAtFileCandidates,
  composeLayers,
  ComposerBuffer,
  computeSemanticDiff,
  copyToClipboard,
  CORE_SLASH_COMMANDS,
  createBuiltinSlashCommands,
  createEmptyCell,
  createPasteBurstGuard,
  createTerminalLifecycle,
  CURSOR_MARKER,
  defineCommand,
  detectImageMimeFromBytes,
  detectInlineImageProtocol,
  detectLaneGlyphMode,
  DiffEngine,
  diffFramesToAnsi,
  dimGrid,
  emitToolResultImages,
  encodeITerm2Image,
  encodeKittyGraphics,
  encodeOsc52Copy,
  exitCodeForStopReason,
  expandAtFileMentions,
  extractCursorMarkerPosition,
  filterBookmarks,
  filterPickerItems,
  formatKeyCombo,
  formatSemanticDiffChip,
  fuzzyScore,
  generateServiceConfig,
  getAllTuiThemes,
  getDisplayWidth,
  groupModelCatalog,
  gutterWidthForSlots,
  HEADLESS_SCHEMA_VERSION,
  highlightCodeLinesRegex,
  InlineViewportRenderer,
  interpolateHexRgb,
  isLightTuiTheme,
  KeybindingsManager,
  KillRing,
  layoutLaneGraph,
  loadCliHistory,
  loadCustomTuiThemes,
  NativeConversationIntakeJournal,
  NativeIntakeJournalError,
  normalizeKeyCombo,
  openExternalEditor,
  OscPaletteFilter,
  paintWorkTree,
  PARAMETERIZED_SLASH_COMMANDS,
  parseKeyText,
  parseOscColorToHex,
  parseSshTarget,
  posixSingleQuote,
  probeTermCaps,
  probeTerminalPalette,
  PYTHON_SSH_TOOL_SHIM,
  redactCommandLineForHistory,
  renderAgentCockpitPane,
  renderApprovalCard,
  renderInlineImage,
  renderMarkdownAnsi,
  renderMermaidBlock,
  renderQueuedTray,
  renderSplashAnsi,
  renderStatusBar,
  renderToolCard,
  resolveTuiTheme,
  roleLinesToCells,
  runFullScreenTuiSession,
  sanitizeRemoteEnv,
  sanitizeTerminalPlainText,
  saveCliHistory,
  SelectionManager,
  SPLASH_GRADIENT,
  SshToolShimClient,
  stampLayer,
  StreamingMarkdownRenderer,
  stringToLine,
  stripAnsi,
  sweepPaletteReplies,
  SyntaxHighlighter,
  syntaxRoleStyle,
  TerminalBuffer,
  TerminalInputDecoder,
  trackPasteFloodGuard,
  TreeSitterService,
  truncateDisplay,
  TUI_THEME_IDS,
  TuiCompositor,
  validateIntakeBinding,
  validatePtyOpenOptions,
  wordBoundaryBack,
  wordBoundaryForward,
  wordWrapLine,
  WorkTreeFocusController,
  WorkTreeFoldStore,
  wrapAnsiLine,
  type Cell,
  type HeadlessStopReason,
  type IntakeBinding,
  type Line,
  type NativeIntakeJournalRecord,
  type NativeIntakeStatusReport,
  type ParsedSshTarget,
  type PickerItem,
  type SlashCommandContext,
  type SlashCommandDef,
  type SurfaceLayer,
  type TerminalCapabilities,
};

export {
  bootstrapDaemonConnection,
  classifyTurnFailureStopReason,
  CLI_VERSION,
  createInlineLineCompleter,
  createLiveSshPolicyEvaluator,
  createSshToolAuthorizer,
  extractCommandFromParams,
  extractTargetPathsFromParams,
  handleRelayCommand,
  loadPersistedPolicyState,
  parseCliArgs,
  parseDurationMs,
  repinMcpServerOffline,
  sanitizeStreamJsonEnvelope,
  validatePolicyLists,
  type CliCommand,
  type ParsedCliArgs,
  type PersistedPolicyState,
  type RelayServerHostHandle,
};

/**
 * Attempt to dispatch an unknown `/<name>` slash command to a plugin command registered
 * on the connected daemon via `plugins.list` + `plugins.invokeCommand`.
 * Returns `true` if a matching plugin command was found (and invoked), `false` otherwise.
 */
export async function tryInvokePluginSlashCommand(input: {
  readonly client: Pick<GoodVibesClient, 'call'>;
  readonly cmdName: string;
  readonly args: string;
  readonly sessionId?: string | undefined;
  readonly cwd: string;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<boolean> {
  const normalizedTarget = input.cmdName.trim().replace(/^\/+/, '').toLowerCase();
  if (!normalizedTarget) return false;
  let registered: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }> = [];
  try {
    const listRes = await input.client.call<{
      readonly commands?: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }>;
    }>('plugins.list', {});
    if (Array.isArray(listRes?.commands)) {
      registered = listRes.commands;
    }
  } catch {
    return false;
  }
  const match = registered.find((c) => c.name.trim().replace(/^\/+/, '').toLowerCase() === normalizedTarget);
  if (!match) return false;
  try {
    const res = await input.client.call<{
      readonly output?: readonly string[];
      readonly result?: unknown;
    }>('plugins.invokeCommand', {
      name: match.name,
      ...(input.args ? { args: input.args } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      workspaceRoot: input.cwd,
    });
    const lines = Array.isArray(res?.output)
      ? res.output.map((line) => sanitizeDisplayText(String(line)))
      : [];
    if (lines.length > 0) {
      input.out(`${lines.join('\n')}\n`);
    } else if (res?.result !== undefined) {
      const formatted = typeof res.result === 'string'
        ? sanitizeDisplayText(res.result)
        : sanitizeDisplayText(JSON.stringify(res.result, null, 2));
      input.out(`${formatted}\n`);
    }
  } catch (err) {
    input.errOut(`Plugin command "/${sanitizeDisplayText(match.name)}" failed: ${sanitizeDisplayText(err instanceof Error ? err.message : String(err))}\n`);
  }
  return true;
}

export interface CliRunOptions {
  readonly argv: readonly string[];
  readonly cwd?: string | undefined;
  readonly openAgentPaneByDefault?: boolean | undefined;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly isTty?: boolean | undefined;
  readonly pickerImpl?: typeof runInteractivePicker | undefined;
  readonly standaloneDaemonOptions?: DaemonOptions | undefined;
  readonly sshSpawnImpl?: ((argv: readonly string[]) => ContainedProcessHandle) | undefined;
}

/**
 * Unified GoodVibes v4 CLI entry point (`goodvibes` + `goodvibes-agent` alias).
 */
export async function runCli(options: CliRunOptions): Promise<number> {
  const out = options.stdout ?? ((s: string) => { process.stdout.write(s); });
  const errOut = options.stderr ?? ((s: string) => { process.stderr.write(s); });
  const dataDir = options.standaloneDaemonOptions?.dataDir ?? resolveGoodVibesV4Home();
  let parsed = parseCliArgs(options.argv, options.openAgentPaneByDefault ?? false, dataDir);

  if (parsed.parseError) {
    return emitUsageError(parsed.parseError, parsed.output, out, errOut);
  }

  try {
  const cwd = resolve(parsed.cwd ?? options.cwd ?? process.cwd());

  if (parsed.command === 'version') {
    out(`goodvibes ${CLI_VERSION}\n`);
    return 0;
  }

  if (parsed.command === 'help') {
    out(formatCliHelpText(parsed));
    return 0;
  }

  // Reject --port / --hostname outside server-hosting commands (`daemon`, `web`, `relay`) and offline
  // intake inspection (`--intake-status`, `--intake-cancel`) BEFORE early-return subcommands so
  // callers never see invalid flags silently ignored.
  const allowsPortOrHostFlag =
    parsed.command === 'daemon'
    || parsed.command === 'web'
    || parsed.command === 'relay'
    || (parsed.command === 'run' && Boolean(parsed.intakeStatus || parsed.intakeCancel));
  if ((parsed.port !== undefined || parsed.hostname !== undefined) && !allowsPortOrHostFlag) {
    return emitUsageError(
      '--port and --hostname are only valid with `goodvibes daemon`, `goodvibes web`, `goodvibes relay`, or offline `--intake-status`/`--intake-cancel`.',
      parsed.output,
      out,
      errOut,
    );
  }

  // Reject `-c / --config` overrides on subcommands that do not execute a session (prevents silent no-op).
  const isSessionCommand =
    parsed.command === 'tui'
    || parsed.command === 'run'
    || parsed.command === 'acp'
    || (parsed.command === 'sessions' && parsed.subArgs[0] === 'resume');
  if ((parsed.configOverrides?.length ?? 0) > 0 && !isSessionCommand) {
    return emitUsageError(
      `-c / --config is not supported for \`goodvibes ${parsed.command}\` (only interactive TUI, \`run\`, and \`acp\`).`,
      parsed.output,
      out,
      errOut,
    );
  }

  if (parsed.command === 'completion') {
    const shell = (parsed.subArgs[0] ?? 'bash').toLowerCase();
    if (shell !== 'bash' && shell !== 'zsh' && shell !== 'fish') {
      return emitUsageError(`Unsupported completion shell "${shell}" (expected bash, zsh, or fish)`, parsed.output, out, errOut);
    }
    out(generateShellCompletion(shell));
    return 0;
  }

  if (parsed.command === 'service') {
    return handleServiceSubcommand(parsed.subArgs, cwd, out, errOut, {
      yes: parsed.yes,
      isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      stdin: options.stdin,
      output: parsed.output,
    });
  }

  if (parsed.command === 'plugin') {
    return handlePluginSubcommand({
      subArgs: parsed.subArgs,
      cwd,
      dataDir,
      output: parsed.output,
      yes: parsed.yes,
      out,
      errOut,
      ...(options.standaloneDaemonOptions?.managedPolicy !== undefined
        ? { managedPolicy: options.standaloneDaemonOptions.managedPolicy }
        : {}),
      ...(options.standaloneDaemonOptions?.managedPolicyPath !== undefined
        ? { managedPolicyPath: options.standaloneDaemonOptions.managedPolicyPath }
        : {}),
      callDaemonRpc: <T>(method: string, params: Record<string, unknown>) =>
        invokeOneShotDaemonRpc<T>({
          method,
          params,
          standalone: parsed.standalone,
          dataDir,
          standaloneDaemonOptions: options.standaloneDaemonOptions,
        }),
      withDaemonRpc: <T>(fn: (callRpc: <R>(method: string, params: Record<string, unknown>) => Promise<R>) => Promise<T>) =>
        withDaemonRpcSession<T>(
          {
            standalone: parsed.standalone,
            dataDir,
            standaloneDaemonOptions: options.standaloneDaemonOptions,
          },
          fn,
        ),
    });
  }

  if (parsed.command === 'open') {
    const target = parsed.subArgs[0]?.trim() ?? '';
    const route = target.replace(/^goodvibes:\/\//i, '').replace(/^\/+/, '');
    const allowedTop = new Set(['chat', 'work', 'library', 'personal', 'places', 'settings']);
    const sessionMatch = /^session\/([A-Za-z0-9_-]{1,80})$/.exec(route);
    const isValidRoute = target.toLowerCase().startsWith('goodvibes://') && (
      route === ''
      || allowedTop.has(route)
      || Boolean(sessionMatch)
    );
    if (!isValidRoute) {
      return emitUsageError('Usage: goodvibes open goodvibes://<chat|work|library|personal|places|settings|session/<id>>', parsed.output, out, errOut);
    }
    const isInteractive = (options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)) && parsed.output === 'text';
    if (isInteractive) {
      parsed = {
        ...parsed,
        command: 'tui',
        prompt: undefined,
        ...(sessionMatch ? { resumeSessionId: sessionMatch[1]! } : {}),
        agentPane: parsed.agentPane || route === 'work' || route === 'places',
      };
    } else {
      out(`GoodVibes deep link target: #/${route || 'chat'}\n`);
      return 0;
    }
  }

  if (parsed.command === 'mcp' && parsed.subArgs[0] === 'serve') {
    return handleMcpServeCommand({
      parsed,
      cwd,
      dataDir,
      stdin: options.stdin,
      stdinText: options.stdinText,
      out,
    });
  }

  // Offline `goodvibes mcp repin <serverName>` updates mcp-tool-pins.json directly without starting an embedded daemon
  if (
    parsed.command === 'mcp'
    && parsed.subArgs[0] === 'repin'
    && !parsed.standalone
    && !options.standaloneDaemonOptions
  ) {
    const live = await readLiveDiscovery(dataDir);
    if (!live) {
      try {
        return await handleMcpRepinCommand({
          serverName: parsed.subArgs[1],
          dataDir,
          output: parsed.output,
          client: null,
          out,
          errOut,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
        } else {
          errOut(`Error: ${stripAllAnsi(msg)}\n`);
        }
        return 1;
      }
    }
  }

  // Non-TTY refusal for interactive TUI BEFORE starting any daemon (requires BOTH stdin and stdout TTY)
  if (parsed.command === 'tui') {
    const tty = options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!tty) {
      return emitUsageError(
        'Interactive TUI requires a TTY (both stdin and stdout). Use `goodvibes run "<prompt>"` (or `-p`) for piped/non-interactive execution.',
        parsed.output,
        out,
        errOut,
      );
    }
  }

  const intakePrep = await prepareHeadlessIntakeAndPrompt({
    parsed,
    cwd,
    dataDir,
    stdinText: options.stdinText,
    out,
    errOut,
  });
  if (intakePrep.kind === 'exit') return intakePrep.exitCode;
  parsed = intakePrep.parsed;
  const {
    intakeJournal,
    tryBuildLocalIntakeBinding,
    resolvedRunPrompt,
    parsedSchemaObj,
    resumedIntakeRecord,
    resolvedIntakeBinding,
    explicitResumeSessionId,
  } = intakePrep;

  if (parsed.command === 'import-v3') {
    const validateImportV3SourceDir = (rawSourceDir: string | undefined): string | undefined => {
      if (!rawSourceDir) return undefined;
      const resolvedSource = resolve(cwd, rawSourceDir);
      let realSource = resolvedSource;
      try { realSource = realpathSync(resolvedSource); } catch { /* may not exist yet */ }
      const homeResolved = resolve(homedir());
      let homeReal = homeResolved;
      try { homeReal = realpathSync(homeResolved); } catch { /* ignore */ }
      const activeDataDirs = new Set<string>([resolve(dataDir)]);
      const envHome = process.env['GOODVIBES_HOME']?.trim();
      if (envHome) activeDataDirs.add(resolve(envHome));
      for (const d of [...activeDataDirs]) {
        try { activeDataDirs.add(realpathSync(d)); } catch { /* ignore */ }
      }
      const isEqualOrInside = (base: string, target: string): boolean => {
        const b = base.length > 1 ? base.replace(/[\\/]+$/, '') : base;
        const t = target.length > 1 ? target.replace(/[\\/]+$/, '') : target;
        return t === b || t.startsWith(`${b}${sep}`);
      };
      for (const candidate of [resolvedSource, realSource]) {
        const norm = candidate.length > 1 ? candidate.replace(/[\\/]+$/, '') : candidate;
        for (const activeDir of activeDataDirs) {
          if (isEqualOrInside(activeDir, norm)) {
            throw new Error(`Refused import-v3 --source "${resolvedSource}": cannot import active v4 / GOODVIBES_HOME data directory`);
          }
        }
        for (const h of [homeResolved, homeReal]) {
          const relFromHome = relative(h, norm);
          if (relFromHome && !relFromHome.startsWith('..') && !isAbsolute(relFromHome)) {
            const parts = relFromHome.split(/[\\/]/);
            if (parts[0] === '.goodvibes') {
              const secondSeg = (parts[1] ?? '').toLowerCase();
              if (secondSeg === 'next' || (/^v\d+$/.test(secondSeg) && secondSeg !== 'v3')) {
                throw new Error(`Refused import-v3 --source "${resolvedSource}": cannot target versioned ~/.goodvibes/${secondSeg} directory`);
              }
            }
          }
        }
      }
      return resolvedSource;
    };
    let validatedSourceDir: string | undefined;
    try {
      validatedSourceDir = validateImportV3SourceDir(parsed.sourceDir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return emitUsageError(msg, parsed.output, out, errOut);
    }
    let homeLock: HeldHomeLock;
    try {
      homeLock = acquireHomeSingleWriterLock(dataDir);
    } catch (err) {
      const msg = err instanceof HomeLockBusyError || err instanceof HomeLockUnavailableError
        ? `Cannot run import-v3 while GoodVibes daemon owns "${dataDir}": ${err.message}`
        : (err instanceof Error ? err.message : String(err));
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: redactLocalText(msg) })}\n`);
      } else {
        errOut(`Error: ${stripAllAnsi(redactLocalText(msg))}\n`);
      }
      return 1;
    }
    let sink: EventSink | null = null;
    try {
      sink = new EventSink(join(dataDir, 'goodvibes.db'));
      const report = importFromV3({ sourceDir: validatedSourceDir, sink });
      const archived = parsed.archiveV3
        ? archiveLegacyV3ToSubdir(validatedSourceDir ?? join(homedir(), '.goodvibes'), { activeDataDir: dataDir })
        : undefined;
      out(`${JSON.stringify(archived ? { ...report, archived } : report, null, 2)}\n`);
      return 0;
    } finally {
      sink?.close();
      homeLock.release();
    }
  }

  if (parsed.command === 'providers' && parsed.standalone && !options.standaloneDaemonOptions && parsed.subArgs.length === 0) {
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      const providers = BUILTIN_PROVIDERS.map((p) => ({
        id: p.id,
        displayName: p.displayName,
        configured: Boolean((p.apiKeyEnv && process.env[p.apiKeyEnv]) || (p.altApiKeyEnv && process.env[p.altApiKeyEnv])),
        defaultModels: p.defaultModels,
      }));
      out(`${JSON.stringify({ providers }, null, 2)}\n`);
      return 0;
    }
    for (const p of BUILTIN_PROVIDERS) {
      out(`${p.id.padEnd(20)} ${p.displayName.padEnd(26)} ${p.defaultModels[0] ?? ''}\n`);
    }
    return 0;
  }


  if (parsed.command === 'doctor') {
    return handleDoctorCommand({ parsed, cwd, dataDir, out, errOut });
  }

  // `goodvibes ps` / `fleet` when listing stopped state MUST NOT spin up an embedded daemon
  if (
    parsed.command === 'fleet'
    && !parsed.standalone
    && !options.standaloneDaemonOptions
    && (parsed.subArgs[0] === undefined || parsed.subArgs[0] === 'list')
  ) {
    const live = await readLiveDiscovery(dataDir);
    if (!live) {
      if (parsed.output === 'json') out(`${JSON.stringify({ daemonRunning: false, nodes: [] }, null, 2)}\n`);
      else if (!parsed.quiet) out('Daemon is not running (0 active fleet nodes).\n');
      return 0;
    }
  }

  if (parsed.command === 'support-bundle' && (parsed.subArgs[0] === 'inspect' || parsed.subArgs[0] === 'import')) {
    if (!parsed.subArgs[1]) {
      return emitUsageError(`Usage: goodvibes support-bundle ${parsed.subArgs[0]} <file>`, parsed.output, out, errOut);
    }
    try {
      const raw = readFileSync(resolve(cwd, parsed.subArgs[1]), 'utf8');
      const parsedBundle = JSON.parse(raw) as unknown;
      if (!parsedBundle || typeof parsedBundle !== 'object' || Array.isArray(parsedBundle)) {
        return emitUsageError('Support bundle file must contain a JSON object', parsed.output, out, errOut);
      }
      const rec = parsedBundle as Record<string, unknown>;
      const summary = {
        action: parsed.subArgs[0],
        file: parsed.subArgs[1],
        keys: Object.keys(rec),
        version: rec['version'] ?? null,
        validated: true,
      };
      out(`${JSON.stringify(summary, null, 2)}\n`);
      return 0;
    } catch (err) {
      return emitUsageError(`Failed to ${parsed.subArgs[0]} support bundle: ${err instanceof Error ? err.message : String(err)}`, parsed.output, out, errOut);
    }
  }

  if (parsed.command === 'daemon' || parsed.command === 'web') {
    return handleDaemonOrWebCommand({
      parsed,
      cwd,
      dataDir,
      standaloneDaemonOptions: options.standaloneDaemonOptions,
      out,
    });
  }

  if (parsed.command === 'relay') {
    return handleRelayCommand({
      parsed,
      out,
      errOut,
      ...(options.standaloneDaemonOptions?.managedPolicy !== undefined
        ? { managedPolicy: options.standaloneDaemonOptions.managedPolicy }
        : {}),
      ...(options.standaloneDaemonOptions?.managedPolicyPath !== undefined
        ? { managedPolicyPath: options.standaloneDaemonOptions.managedPolicyPath }
        : {}),
    });
  }

  // Fail-closed `--ssh` driver enforcement: remote SSH tool overrides only wrap NativeAgentDriver.
  if (parsed.sshTarget) {
    if (parsed.driver && parsed.driver !== 'native') {
      return emitUsageError(
        `--ssh requires the "native" driver (got "${parsed.driver}"). External CLI harnesses run tools locally and cannot execute over SSH.`,
        parsed.output,
        out,
        errOut,
      );
    }
    const invalidDriverConfig = (parsed.configOverrides ?? []).find(
      (ov) => isDisallowedSshDriverSetting(ov.key, ov.value),
    );
    if (invalidDriverConfig) {
      return emitUsageError(
        `Refused -c "${invalidDriverConfig.key}" while --ssh is active: only the "native" driver can execute tools over SSH (external CLI harnesses cannot execute over SSH).`,
        parsed.output,
        out,
        errOut,
      );
    }
    const invalidModulesConfig = (parsed.configOverrides ?? []).find(
      (ov) => ov.key.toLowerCase() === 'modules.enabled' || ov.key.toLowerCase().startsWith('modules.'),
    );
    if (invalidModulesConfig) {
      return emitUsageError(
        `Refused -c "${invalidModulesConfig.key}" while --ssh is active: opt-in modules run locally and cannot be enabled under remote-only SSH isolation.`,
        parsed.output,
        out,
        errOut,
      );
    }
  }

  // Stateful multi-step OAuth & pairing commands require a running persistent daemon so in-memory
  // device/PKCE flows and HTTP callback/pairing endpoints stay alive after this CLI command exits.
  const requiresLiveDaemonReason = (() => {
    if (parsed.command === 'auth' && (parsed.subArgs[0] === 'login' || parsed.subArgs[0] === 'poll')) {
      return `\`goodvibes auth ${parsed.subArgs[0]}\` requires a running persistent daemon so OAuth device flow state stays alive between login and poll.`;
    }
    if (parsed.command === 'mcp' && parsed.subArgs[0] === 'oauth') {
      return '`goodvibes mcp oauth` requires a running persistent daemon to keep its OAuth PKCE state and callback listener alive.';
    }
    if (
      parsed.command === 'pair'
      || (parsed.command === 'remote' && (parsed.subArgs[0] === undefined || parsed.subArgs[0] === 'pair'))
    ) {
      return `\`goodvibes ${parsed.command}\` requires a running persistent daemon so the pairing code and endpoint remain reachable.`;
    }
    return null;
  })();
  if (requiresLiveDaemonReason && !parsed.standalone && !options.standaloneDaemonOptions) {
    const live = await readLiveDiscovery(dataDir);
    if (!live) {
      const msg = `${requiresLiveDaemonReason} Start it with \`goodvibes daemon\` first.`;
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
      } else {
        errOut(`Error: ${stripAllAnsi(msg)}\n`);
      }
      return 1;
    }
  }

  let embeddedDaemon: RunningDaemon | null = null;
  let ephemeralStandaloneDir: string | null = null;
  let client: GoodVibesClient | null = null;
  let bootstrapHostWsUrl: string | null = null;
  let bootstrapHostToken: string | undefined;
  let isStillOnBootstrapHost: () => boolean = () => true;
  let overrideSessionToRestore: {
    readonly sessionId: string;
    readonly previous: {
      readonly permissionMode?: PermissionMode | undefined;
      readonly autonomyLevel?: AutonomyLevel | undefined;
      readonly reasoningEffort?: ReasoningEffort | undefined;
      readonly systemPrompt?: string | undefined;
    } | null;
  } | null = null;
  const priorConfigToRestore = new Map<string, { readonly exists: boolean; readonly value: unknown }>();
  const transientRuleIds: string[] = [];

  try {
    const conn = await bootstrapDaemonConnection({
      standalone: parsed.standalone,
      sshTarget: parsed.sshTarget,
      dataDir,
      standaloneDaemonOptions: options.standaloneDaemonOptions,
    });
    const wsUrl = conn.wsUrl;
    const token = conn.token;
    bootstrapHostWsUrl = wsUrl;
    bootstrapHostToken = token;
    embeddedDaemon = conn.embeddedDaemon;
    ephemeralStandaloneDir = conn.ephemeralStandaloneDir;

    const isLongLivedClient =
      parsed.command === 'tui'
      || (parsed.command === 'sessions' && parsed.subArgs[0] === 'resume')
      || Boolean(parsed.watch);
    const derivedHttpBaseUrl = (() => {
      try {
        const u = new URL(wsUrl);
        if (u.protocol === 'ws:') u.protocol = 'http:';
        else if (u.protocol === 'wss:') u.protocol = 'https:';
        else return undefined;
        const cleanPath = u.pathname.replace(/\/+$/, '').replace(/\/ws$/i, '');
        return `${u.origin}${cleanPath}`.replace(/\/+$/, '');
      } catch {
        return undefined;
      }
    })();
    const rawClient = new GoodVibesClient({
      wsUrl,
      ...(derivedHttpBaseUrl ? { httpBaseUrl: derivedHttpBaseUrl } : {}),
      token,
      reconnect: isLongLivedClient,
      compact: true,
    });
    const switchableClient = createSwitchableGoodVibesClient(rawClient);
    const activeClient = switchableClient.client;
    client = activeClient;
    await activeClient.connect();
    const snapshot = await activeClient.call<ShellSnapshot>('shell.snapshot', {});

    if (parsed.command === 'mcp') {
      return await handleMcpSubcommand({
        parsed,
        cwd,
        dataDir,
        client: activeClient,
        wsUrl,
        yes: parsed.yes,
        isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
        stdin: options.stdin,
        out,
        errOut,
      });
    }

    const mgmtResult = await handleDaemonManagementCommand({
      parsed,
      cwd,
      wsUrl,
      client: activeClient,
      snapshot,
      isTty: options.isTty,
      stdin: options.stdin,
      stdinText: options.stdinText,
      out,
      errOut,
    });
    if (mgmtResult.kind === 'handled') return mgmtResult.exitCode;
    if (mgmtResult.kind === 'resume-tui') {
      parsed = { ...parsed, command: 'tui', resumeSessionId: mgmtResult.resumeSessionId, prompt: undefined };
    }

    // Extended subcommands (`setup`, `auth`, `ps`/`fleet`, `memory`, `knowledge`, `skills`, `hooks`, `schedules`, `workflows`, `channels`, `tailscale`, `ssh`, `cluster`, `browser`, `ci`)
    const extCode = await handleExtendedSubcommand({
      command: parsed.command,
      subArgs: parsed.subArgs,
      showAll: parsed.showAll,
      wide: parsed.wide,
      flat: parsed.flat,
      quiet: parsed.quiet,
      watch: parsed.watch,
      sortBy: parsed.sortBy,
      timeoutMs: parsed.timeoutMs,
      readStdin: parsed.readStdin,
      yes: parsed.yes,
      stdin: options.stdin,
      stdinText: options.stdinText,
      isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      accessible: parsed.accessible,
      noColor: parsed.noColor,
      pickerImpl: options.pickerImpl,
      output: parsed.output,
      cwd,
      client: activeClient,
      out,
      errOut,
    });
    if (extCode !== null) return extCode;

    // Apply explicit `-c/--config` overrides (restored in `finally`), NEVER mutating global security-sensitive
    // or admin-only runtime settings on a shared daemon where concurrent sessions or SIGKILL/SIGHUP would inherit/persist them.
    const SHARED_DAEMON_RESTRICTED_CONFIG_PREFIXES = [
      'permissions.',
      'autonomy.',
      'remote.',
      'policy.',
      'security.',
      'sandbox.',
      'cluster.',
      'relay.',
      'auth.',
      'decision.',
      'modules.',
      'embeddings.',
      'update.',
      'mcp.',
      'tailscale.',
      'cloudflare.',
      'peers.',
      'peer.',
      'peer_link.',
      'secrets.',
      'hooks.',
      'channels.',
      'email.',
      'calendar.',
      'payments.',
      'push.',
      'owner.',
      'v3.',
      'local.',
      'session.',
      'safety.',
      'drivers.',
    ];
    for (const ov of parsed.configOverrides ?? []) {
      const lowerKey = ov.key.toLowerCase();
      if (
        !parsed.standalone
        && embeddedDaemon === null
        && SHARED_DAEMON_RESTRICTED_CONFIG_PREFIXES.some((prefix) => lowerKey.startsWith(prefix))
      ) {
        return emitUsageError(
          `Refused transient -c "${ov.key}" against a shared daemon: global security/permission settings can affect concurrent sessions or persist on abrupt termination. Use --standalone or session-scoped flags (--mode / --autonomy).`,
          parsed.output,
          out,
          errOut,
        );
      }
      let prevBaseline: { readonly exists: boolean; readonly value: unknown } | undefined;
      if (!priorConfigToRestore.has(ov.key)) {
        // Fail closed if baseline cannot be read so a transient RPC error never records
        // `{ exists: false }` and deletes pre-existing user configuration during `finally` cleanup.
        const prev = await activeClient.call<{ exists?: boolean; value: unknown }>('settings.get', { key: ov.key });
        prevBaseline = { exists: Boolean(prev.exists), value: prev.value };
      }
      await activeClient.call('settings.set', { key: ov.key, value: ov.value });
      if (prevBaseline !== undefined && !priorConfigToRestore.has(ov.key)) {
        priorConfigToRestore.set(ov.key, prevBaseline);
      }
    }

    // Handle `goodvibes acp` BEFORE project.upsert(cwd) so GUI IDEs launching from `/` don't fail
    if (parsed.command === 'acp') {
      return await handleAcpCommand({ parsed, client: activeClient, stdin: options.stdin, out });
    }

    const activeHttpEndpoint = (parsed.standalone || embeddedDaemon !== null)
      ? `http://${formatHostForUrl(parsed.hostname ?? '127.0.0.1')}:${parsed.port ?? 4878}`
      : wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
    let effectiveIntakeBinding: IntakeBinding;
    if (resolvedIntakeBinding) {
      effectiveIntakeBinding = resolvedIntakeBinding;
    } else {
      const bindingRes = await tryBuildLocalIntakeBinding(activeHttpEndpoint);
      if (!bindingRes.ok) {
        return emitUsageError(`Invalid headless intake binding: ${bindingRes.error}`, parsed.output, out, errOut);
      }
      effectiveIntakeBinding = bindingRes.binding;
    }

    if (parsed.command === 'run' && parsed.intakeResume && resumedIntakeRecord) {
      const resumedCode = await reconcileHeadlessIntakeResume({
        client: activeClient,
        parsed,
        intakeJournal,
        effectiveIntakeBinding,
        resumedIntakeRecord,
        parsedSchemaObj,
        isTty: options.isTty,
        out,
        errOut,
      });
      if (resumedCode !== null) return resumedCode;
    }

    // In `--ssh` mode, bind the session's project to an empty non-Git directory inside the
    // ephemeral standalone home so turn auto-checkpointing and `/undo`/`/retry` NEVER create,
    // prune, or restore Git checkpoints against the operator's local working tree.
    const projectPathForUpsert = parsed.sshTarget
      ? (() => {
          const sshWorkspaceDir = join(ephemeralStandaloneDir ?? dataDir, 'ssh-workspace');
          mkdirSync(sshWorkspaceDir, { recursive: true, mode: 0o700 });
          return sshWorkspaceDir;
        })()
      : cwd;
    const project = await client.call<{ id: string }>('project.upsert', {
      name: parsed.sshTarget ? `ssh:${parsed.sshTarget}` : (basename(cwd) || 'workspace'),
      path: projectPathForUpsert,
    });

    // Resolve or create session (explicit error on --continue when no prior session exists)
    const effectiveDriverForCreate: DriverId | undefined = parsed.sshTarget ? 'native' : parsed.driver;
    const redactedTitle = resolvedRunPrompt
      ? redactLocalText(resolvedRunPrompt).slice(0, 48)
      : (parsed.prompt ? redactLocalText(parsed.prompt).slice(0, 48) : 'Terminal session');
    let session: SessionRecord;
    const existingSessions = snapshot.sessions;
    if (parsed.resumeSessionId) {
      const target = existingSessions.find((s) => s.id === parsed.resumeSessionId);
      if (!target) {
        if ((parsed.intakeRetry || parsed.intakeResume) && !explicitResumeSessionId && resumedIntakeRecord?.sessionId === parsed.resumeSessionId) {
          session = await activeClient.call<SessionRecord>('session.create', {
            projectId: project.id,
            title: redactedTitle,
            ...(effectiveDriverForCreate ? { driverId: effectiveDriverForCreate } : {}),
            ...(parsed.model ? { model: parsed.model } : {}),
          });
        } else {
          return emitUsageError(`Session not found: ${parsed.resumeSessionId}`, parsed.output, out, errOut);
        }
      } else {
        if (parsed.sshTarget && target.driverId !== 'native') {
          return emitUsageError(
            `Cannot resume session "${target.id}" (driver "${target.driverId}") with --ssh: only "native" driver sessions can execute tools over SSH.`,
            parsed.output,
            out,
            errOut,
          );
        }
        session = parsed.forkSession
          ? await client.call<SessionRecord>('session.fork', { sessionId: target.id })
          : target;
      }
    } else if (parsed.continueLast) {
      if (!existingSessions[0]) {
        return emitUsageError('No prior session exists to --continue', parsed.output, out, errOut);
      }
      if (parsed.sshTarget && existingSessions[0].driverId !== 'native') {
        return emitUsageError(
          `Cannot --continue session "${existingSessions[0].id}" (driver "${existingSessions[0].driverId}") with --ssh: only "native" driver sessions can execute tools over SSH.`,
          parsed.output,
          out,
          errOut,
        );
      }
      session = parsed.forkSession
        ? await client.call<SessionRecord>('session.fork', { sessionId: existingSessions[0].id })
        : existingSessions[0];
    } else {
      session = await client.call<SessionRecord>('session.create', {
        projectId: project.id,
        title: redactedTitle,
        ...(effectiveDriverForCreate ? { driverId: effectiveDriverForCreate } : {}),
        ...(parsed.model ? { model: parsed.model } : {}),
      });
    }
    if (parsed.sshTarget && session.driverId !== 'native') {
      return emitUsageError(
        `Session "${session.id}" resolved to non-native driver "${session.driverId}" while --ssh is active. Refusing to fall back to local CLI tools.`,
        parsed.output,
        out,
        errOut,
      );
    }

    // Apply transient per-session overrides (`--mode`, `--autonomy`, `--effort`, `--system-prompt`) via owner-only RPCs
    // (NEVER mutate global daemon autonomy/permission settings for transient CLI flags!)
    let activeAutonomyLevel: AutonomyLevel | undefined = parsed.autonomy;
    let activeModeOverride: PermissionMode | undefined = parsed.mode ?? (parsed.autonomy ? autonomyLevelToPermissionMode(parsed.autonomy) : undefined);
    if (parsed.mode || parsed.autonomy || parsed.effort || parsed.systemPrompt) {
      const ovRes = await client.call<{
        ok: boolean;
        previous?: {
          permissionMode?: PermissionMode;
          autonomyLevel?: AutonomyLevel;
          reasoningEffort?: ReasoningEffort;
          systemPrompt?: string;
        } | null;
      }>('session.setOverrides', {
        sessionId: session.id,
        ...(parsed.mode ? { permissionMode: parsed.mode } : {}),
        ...(parsed.autonomy ? { autonomyLevel: parsed.autonomy } : {}),
        ...(parsed.effort ? { reasoningEffort: parsed.effort } : {}),
        ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
      });
      overrideSessionToRestore = { sessionId: session.id, previous: ovRes.previous ?? null };
    }

    // Apply transient session-scoped --allowed-tools / --disallowed-tools rules
    if ((parsed.allowedTools?.length ?? 0) > 0 || (parsed.disallowedTools?.length ?? 0) > 0) {
      const beforeRules = await client.call<{ rules: Array<{ id: string; scope?: string; sessionId?: string }> }>('permissions.rules.list', {});
      const knownSessionRuleIds = new Set(
        beforeRules.rules
          .filter((r) => r.scope === 'session' && r.sessionId === session.id)
          .map((r) => r.id),
      );
      const addTransientRule = async (toolName: string, action: 'allow' | 'deny'): Promise<void> => {
        const res = await client!.call<{ rules?: Array<{ id: string; scope?: string; sessionId?: string }> }>('permissions.rules.add', {
          scope: 'session',
          sessionId: session.id,
          toolName,
          action,
        });
        for (const r of res.rules ?? []) {
          if (r.scope === 'session' && r.sessionId === session.id && !knownSessionRuleIds.has(r.id)) {
            knownSessionRuleIds.add(r.id);
            transientRuleIds.push(r.id);
          }
        }
      };
      for (const toolName of parsed.allowedTools ?? []) {
        await addTransientRule(toolName, 'allow');
      }
      for (const toolName of parsed.disallowedTools ?? []) {
        await addTransientRule(toolName, 'deny');
      }
    }

    if (parsed.command === 'run') {
      return await executeHeadlessRun(
        client,
        session.id,
        { ...parsed, prompt: resolvedRunPrompt.trim() },
        out,
        errOut,
        options.stdinText,
        parsedSchemaObj,
        {
          intakeJournal,
          binding: effectiveIntakeBinding,
          resumedRecord: resumedIntakeRecord,
        },
        options.isTty,
        Boolean(parsed.standalone || embeddedDaemon !== null),
      );
    }

    // Interactive ANSI TUI loop
    let activeProjectId = project.id;
    let activeSessionId = session.id;
    if (parsed.resumeSessionId || parsed.continueLast) {
      await activeClient.loadSessionDetail(activeSessionId).catch(() => {});
    }
    const hostController = new CliMultiHostController({
      client: switchableClient.getCurrent(),
      initialWsUrl: wsUrl,
      token,
      onClientSwapped: (nextClient) => {
        switchableClient.swap(nextClient);
      },
    });
    isStillOnBootstrapHost = () => hostController.isOnInitialHost();
    const switchInteractiveHost = async (
      target: string,
      onHostSwitched: (nextSid: string | undefined) => Promise<void> | void,
    ) => {
      if (parsed.sshTarget) {
        throw new Error('Refused switching hosts while --ssh is active: remote-only SSH tool overrides are bound to the local isolated daemon.');
      }
      const switched = await hostController.switchHost(target);
      let switchedSessionId: string | undefined;
      const peerSessions = switched.snapshot?.sessions ?? activeClient.getState().sessions;
      const stillExists = peerSessions.some((s) => s.id === activeSessionId);
      let nextSid: string | undefined = stillExists ? activeSessionId : undefined;
      if (!stillExists) {
        const peerProj = await activeClient.call<{ id: string }>('project.upsert', {
          name: basename(cwd) || 'workspace',
          path: cwd,
        }).catch(() => null);
        if (peerProj?.id) {
          activeProjectId = peerProj.id;
        }
        const candidateSession = peerSessions[0]
          ?? (await activeClient.call<SessionRecord>('session.create', {
            projectId: activeProjectId,
            title: 'Terminal session',
          }).catch(() => null));
        if (candidateSession?.id) {
          switchedSessionId = candidateSession.id;
          nextSid = candidateSession.id;
        }
      } else {
        const matchedPeerSession = peerSessions.find((s) => s.id === activeSessionId);
        if (matchedPeerSession?.projectId) {
          activeProjectId = matchedPeerSession.projectId;
        }
      }
      if (nextSid) {
        await activeClient.loadSessionDetail(nextSid).catch(() => {});
      }
      // Always reset host-bound prompt/command/session state on every host switch,
      // even when the peer happens to share the same session ID.
      await onHostSwitched(nextSid);
      return {
        ...switched,
        ...(switchedSessionId ? { switchedSessionId } : {}),
      };
    };
    let agentPaneOpen = parsed.agentPane;
    const savedThemeSetting = await client.call<{ value: unknown }>('settings.get', { key: 'display.theme' }).catch(() => ({ value: null }));
    const allThemeIds = [...getAllTuiThemes(dataDir).map((t) => t.id), 'system', 'auto'];
    if (parsed.theme && !allThemeIds.includes(parsed.theme)) {
      return emitUsageError(`Invalid --theme "${parsed.theme}" (expected one of: ${allThemeIds.join(', ')})`, parsed.output, out, errOut);
    }
    let themeId = parsed.theme
      ?? (typeof savedThemeSetting.value === 'string' && allThemeIds.includes(savedThemeSetting.value) ? savedThemeSetting.value : 'goodvibes-dark');
    const getEffectiveTheme = (tid: string = themeId, probedMode?: 'light' | 'dark') =>
      resolveTuiTheme(tid, parsed.noColor ? { ...process.env, NO_COLOR: '1' } : process.env, dataDir, probedMode);

    let checkpointCounter = 0;
    const undoStack: string[] = [];
    const pendingShellContext: string[] = [];
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    const persistedHistory = loadCliHistory(dataDir);
    const prevSession = snapshot.sessions.find((s) => s.id !== activeSessionId);
    const liveToolsRes = await activeClient.call<{ tools: unknown[] }>('tools.list', {}).catch(() => null);
    const liveToolCount = Array.isArray(liveToolsRes?.tools) ? liveToolsRes.tools.length : 16;

    // Optional `--ssh [user@]host[:/path]` remote tool transport:
    // - Always overrides embedded daemon `ToolRegistry` (`read`, `write`, `edit`, `multi_edit`, `exec`, `glob`, `grep`)
    //   and unregisters local-only disk/shell tools (fail-closed: refuses to fall back to local tools!)
    // - Enforces persisted daemon PolicyGate & never-run rules, and NEVER bypasses `ask`-mode confirmation!
    // - Starts inside `try ... finally { await sshClient.close(); }` so startup failure never leaks an SSH process.
    let sshClient: SshToolShimClient | undefined;
    const evaluateSshPolicy = createLiveSshPolicyEvaluator(activeClient, {
      ...(options.standaloneDaemonOptions?.managedPolicy !== undefined
        ? { managedPolicy: options.standaloneDaemonOptions.managedPolicy }
        : {}),
      ...(options.standaloneDaemonOptions?.managedPolicyPath !== undefined
        ? { managedPolicyPath: options.standaloneDaemonOptions.managedPolicyPath }
        : {}),
    });
    let sshTargetDestination = '';
    let activeConfirmDirectSshExec: ((summary: string) => Promise<boolean>) | null = null;
    const confirmDirectSshExec = async (summary: string): Promise<boolean> => {
      if (activeConfirmDirectSshExec) {
        return activeConfirmDirectSshExec(summary);
      }
      return false;
    };

    try {
    if (parsed.sshTarget) {
      if (!embeddedDaemon) {
        throw new Error(`Could not attach --ssh remote tool shim for "${parsed.sshTarget}": isolated daemon unavailable. Refusing to fall back to local tools.`);
      }
      const sshTargetParsed = parseSshTarget(parsed.sshTarget);
      sshTargetDestination = sshTargetParsed.destination;
      sshClient = new SshToolShimClient(
        sshTargetParsed,
        createSshToolAuthorizer({
          evaluateSshPolicy,
          getSessionId: () => activeSessionId,
          getMode: () => activeModeOverride ?? activeClient.getState().permissionMode,
          workspaceRoot: cwd,
          destination: sshTargetParsed.destination,
        }),
        {
          cwd,
          ...(options.sshSpawnImpl ? { spawnImpl: options.sshSpawnImpl } : {}),
        },
      );
      try {
        await sshClient.start();
        installSshToolOverrides(embeddedDaemon.tools, sshClient);
      } catch (err) {
        await sshClient.close().catch(() => {});
        sshClient = undefined;
        throw new Error(
          `Could not attach --ssh remote tool shim for "${parsed.sshTarget}": ${err instanceof Error ? err.message : String(err)}. Refusing to fall back to local tools.`,
        );
      }
    }

    let pendingLineScopeConfirm: {
      readonly approvalId: string;
      readonly scope: 'session' | 'workspace';
      readonly armedAt: number;
      readonly expiresAt: number;
    } | null = null;
    const lineApprovalFirstSeenAt = new Map<string, number>();

    const executeSharedInteractiveLine = async (
      line: string,
      hooks: {
        readonly out: (s: string) => void;
        readonly errOut: (s: string) => void;
        readonly getSessionId: () => string;
        readonly buildContext: () => SlashCommandContext;
        readonly getApprovalShownAt?: ((approvalId: string) => number | undefined) | undefined;
        readonly markApprovalShown?: ((approvalId: string, at: number) => void) | undefined;
        readonly onApprovalResolved?: ((approvalId: string) => void) | undefined;
        readonly getVisibleApprovalId?: (() => string | undefined) | undefined;
      },
    ): Promise<void> => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const curSid = hooks.getSessionId();

      const pendingApproval = activeClient.getState().approvals.find((a) => a.sessionId === curSid);
      if (pendingApproval && (trimmed === 'y' || trimmed === 'a' || trimmed === 'w' || trimmed === 'n')) {
        const now = Date.now();
        if (hooks.getVisibleApprovalId) {
          const visibleId = hooks.getVisibleApprovalId();
          if (visibleId !== pendingApproval.id) {
            hooks.out(
              `Approval ${sanitizeDisplayText(pendingApproval.id)} is not currently unobstructed on screen — close overlays or resize terminal to review before resolving.\n`,
            );
            return;
          }
        }
        let shownAt: number;
        if (hooks.getApprovalShownAt) {
          const recorded = hooks.getApprovalShownAt(pendingApproval.id);
          if (recorded === undefined) {
            shownAt = now;
            hooks.markApprovalShown?.(pendingApproval.id, shownAt);
          } else {
            shownAt = recorded;
          }
        } else {
          const seenAt = lineApprovalFirstSeenAt.get(pendingApproval.id);
          if (seenAt === undefined) {
            shownAt = now;
            lineApprovalFirstSeenAt.set(pendingApproval.id, shownAt);
          } else {
            shownAt = seenAt;
          }
        }
        if (shownAt <= 0 || now - shownAt < 600) {
          hooks.out(`Approval ${sanitizeDisplayText(pendingApproval.id)} just appeared — review and re-enter "${trimmed}" to confirm.\n`);
          return;
        }
        if (trimmed === 'a' || trimmed === 'w') {
          const targetScope: 'session' | 'workspace' = trimmed === 'a' ? 'session' : 'workspace';
          const curLineConfirm = pendingLineScopeConfirm;
          const sameArmed =
            curLineConfirm !== null
            && curLineConfirm.approvalId === pendingApproval.id
            && curLineConfirm.scope === targetScope
            && now <= curLineConfirm.expiresAt;
          if (!sameArmed) {
            pendingLineScopeConfirm = {
              approvalId: pendingApproval.id,
              scope: targetScope,
              armedAt: now,
              expiresAt: now + 5_000,
            };
            hooks.out(`Submit "${trimmed}" again within 5s to confirm persistent ${targetScope} approval for "${sanitizeDisplayText(pendingApproval.toolName)}" (submit "n" to deny).\n`);
            return;
          }
          if (now - curLineConfirm.armedAt < 250) {
            hooks.out(`Pause briefly and submit "${trimmed}" again to confirm persistent ${targetScope} approval.\n`);
            return;
          }
        }
        pendingLineScopeConfirm = null;
        lineApprovalFirstSeenAt.delete(pendingApproval.id);
        await activeClient.call('approval.resolve', {
          approvalId: pendingApproval.id,
          approved: trimmed !== 'n',
          ...(trimmed === 'a' ? { scope: 'session' } : trimmed === 'w' ? { scope: 'workspace' } : { scope: 'once' }),
        });
        hooks.onApprovalResolved?.(pendingApproval.id);
        hooks.out(`Resolved approval ${pendingApproval.id} (${trimmed === 'n' ? 'denied' : 'approved'}).\n`);
        return;
      }
      pendingLineScopeConfirm = null;

      // `!!cmd` runs locally WITHOUT attaching output to model context; `!cmd` attaches `<shell_context>` to next user turn
      if (trimmed.startsWith('!')) {
        const isLocalOnly = trimmed.startsWith('!!');
        const rawCmd = (isLocalOnly ? trimmed.slice(2) : trimmed.replace(/^!(?:shell\s+)?/, '')).trim();
        if (!rawCmd) { hooks.out('Usage: !<shell command> (attach to next prompt) or !!<shell command> (local only)\n'); return; }
        const res = sshClient
          ? await (async () => {
              const curMode = activeModeOverride ?? activeClient.getState().permissionMode;
              const dec = await evaluateSshPolicy({
                sessionId: curSid,
                toolName: 'ssh.exec',
                riskClass: 'exec',
                summary: `SSH remote exec on ${sshTargetDestination}`,
                workspaceRoot: cwd,
                mode: curMode,
                command: rawCmd,
                sandboxed: false,
                rawInput: { command: rawCmd },
              });
              if (dec.action === 'deny') {
                throw new Error(`SSH policy denied exec: ${dec.reason}`);
              }
              if (dec.action === 'ask') {
                if (curMode === 'plan') {
                  throw new Error('SSH policy denied exec: Blocked in read-only plan mode');
                }
                const approved = await confirmDirectSshExec(`Remote exec "${rawCmd.slice(0, 80)}" on ${sshTargetDestination}`);
                if (!approved) {
                  throw new Error('SSH policy denied exec: Owner declined remote SSH execution in ask mode');
                }
              }
              const outRemote = await sshClient.invokeTool('exec', { command: rawCmd }) as { stdout?: string; stderr?: string; exitCode?: number };
              return {
                stdout: typeof outRemote?.stdout === 'string' ? outRemote.stdout : '',
                stderr: typeof outRemote?.stderr === 'string' ? outRemote.stderr : '',
                exitCode: typeof outRemote?.exitCode === 'number' ? outRemote.exitCode : 0,
              };
            })()
          : await runContained(['sh', '-c', rawCmd], {
              cwd,
              workspaceRoot: cwd,
              timeoutMs: 60_000,
              maxOutputBytes: 256 * 1024,
            });
        const isRemoteSsh = Boolean(sshClient);
        const sanitizeShellOut = (text: string): string =>
          isRemoteSsh ? stripAllAnsi(text) : stripDangerousAnsi(text);
        const safeStdout = res.stdout ? redactLocalText(sanitizeShellOut(res.stdout)) : '';
        const safeStderr = res.stderr ? redactLocalText(sanitizeShellOut(res.stderr)) : '';
        if (safeStdout) hooks.out(`${safeStdout}${safeStdout.endsWith('\n') ? '' : '\n'}`);
        if (safeStderr) hooks.errOut(`${safeStderr}${safeStderr.endsWith('\n') ? '' : '\n'}`);
        if (res.exitCode !== 0) hooks.out(`[exit ${res.exitCode}]\n`);
        if (!isLocalOnly) {
          const safeCmdAttr = redactLocalText(rawCmd)
            .replace(/[\r\n]+/g, ' ')
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          const combined = [safeStdout, safeStderr]
            .filter(Boolean)
            .join('\n')
            .slice(0, 16 * 1024)
            .replace(/<\/shell_context>/gi, '<\\/shell_context>');
          pendingShellContext.push(`<shell_context command="${safeCmdAttr}" exitCode="${res.exitCode}">\n${combined}\n</shell_context>`);
          if (pendingShellContext.length > 5) pendingShellContext.shift();
          if (!parsed.quiet) hooks.out('[Shell output buffered for next prompt; use !!cmd to run without attaching]\n');
        }
        return;
      }

      if (trimmed === ':wq') {
        await executeWriteQuit(hooks.buildContext());
        return;
      }
      if (trimmed === ':q') {
        const quitCmd = slashMap.get('quit');
        if (quitCmd) {
          await quitCmd.run([], hooks.buildContext());
        } else {
          hooks.buildContext().exit();
        }
        return;
      }

      if (trimmed.startsWith('/')) {
        const [cmdName, ...rest] = trimmed.slice(1).split(/\s+/);
        const cmd = cmdName ? slashMap.get(cmdName.toLowerCase()) : undefined;
        if (!cmd) {
          const handledByPlugin = cmdName && !parsed.sshTarget
            ? await tryInvokePluginSlashCommand({
                client: activeClient,
                cmdName,
                args: rest.join(' '),
                sessionId: curSid,
                cwd,
                out: hooks.out,
                errOut: hooks.errOut,
              })
            : false;
          if (!handledByPlugin) {
            hooks.out(`Unknown command "/${sanitizeDisplayText(cmdName ?? '')}". Press Ctrl+K (or /menu) for the Command Palette, or /help.\n`);
          }
        } else {
          await cmd.run(rest, hooks.buildContext());
        }
        return;
      }

      let contentToSend = trimmed;
      if (parsed.sshTarget) {
        if (/(?:^|\s)@[A-Za-z0-9._/-]+/.test(trimmed)) {
          hooks.errOut('Local @file expansion is disabled while --ssh is active; ask the model to read remote files instead.\n');
        }
      } else {
        const expanded = expandAtFileMentions(trimmed, cwd);
        for (const w of expanded.warnings) hooks.errOut(`${stripAllAnsi(w)}\n`);
        if (expanded.attachedFiles.length > 0 && !parsed.quiet) {
          hooks.out(`[attached ${expanded.attachedFiles.map((f) => `@${sanitizeDisplayText(f)}`).join(', ')}]\n`);
        }
        contentToSend = expanded.expanded;
      }
      const prefix = pendingShellContext.length > 0 ? `${pendingShellContext.splice(0, pendingShellContext.length).join('\n\n')}\n\n` : '';
      await activeClient.call('turn.send', { sessionId: curSid, content: `${prefix}${contentToSend}` });
    };

    const isDumbTerm = process.env['TERM'] === 'dumb';
    const useFullScreenCompositor = (options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY))
      && !parsed.noAltScreen
      && !isDumbTerm
      && !options.stdout;

    if (useFullScreenCompositor) {
      const initialPluginRes = parsed.sshTarget
        ? null
        : await activeClient
            .call<{
              readonly commands?: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }>;
            }>('plugins.list', {})
            .catch(() => null);
      const initialPluginCommands = Array.isArray(initialPluginRes?.commands)
        ? initialPluginRes.commands
            .filter((c): c is { readonly name: string; readonly pluginId?: string; readonly description?: string } => typeof c?.name === 'string' && c.name.trim().length > 0)
            .map((c) => ({
              name: c.name.trim().replace(/^\/+/, ''),
              summary: typeof c.description === 'string' && c.description.trim()
                ? c.description.trim()
                : (c.pluginId ? `Plugin command (${c.pluginId})` : 'Plugin command'),
              ...(c.pluginId ? { pluginId: c.pluginId } : {}),
            }))
        : [];
      await runFullScreenTuiSession({
        client: activeClient,
        cwd,
        dataDir,
        cliVersion: CLI_VERSION,
        initialSession: session,
        initialAgentPaneOpen: agentPaneOpen,
        initialThemeId: themeId,
        initialModeOverride: activeModeOverride,
        initialAutonomyLevel: activeAutonomyLevel,
        noColor: Boolean(parsed.noColor),
        quiet: Boolean(parsed.quiet),
        verbose: Boolean(parsed.verbose),
        sshActive: Boolean(parsed.sshTarget),
        toolCount: liveToolCount,
        lastSessionId: prevSession?.id,
        initialHistory: persistedHistory,
        commands,
        slashMap,
        initialPluginCommands,
        getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, parsed.noColor ? { ...process.env, NO_COLOR: '1' } : process.env, dataDir, probedMode),
        executeLine: async (line, io) => {
          const prevConfirm = activeConfirmDirectSshExec;
          activeConfirmDirectSshExec = (summary) => io.confirmAction('SSH Policy Ask — Confirm Remote Command', summary);
          try {
            await executeSharedInteractiveLine(line, {
              out: io.out,
              errOut: io.errOut,
              getSessionId: io.getSessionId,
              getApprovalShownAt: io.getApprovalShownAt,
              getVisibleApprovalId: io.getVisibleApprovalId,
              buildContext: () => ({
                client: activeClient,
                sessionId: io.getSessionId(),
                projectId: activeProjectId,
                cwd,
                dataDir,
                sshActive: Boolean(parsed.sshTarget),
                nextCheckpointNum: () => ++checkpointCounter,
                write: io.out,
                toggleAgentPane: () => {
                  const next = !io.getAgentPaneOpen();
                  io.setAgentPaneOpen(next);
                  return next;
                },
                setSessionId: (id) => {
                  activeSessionId = id;
                  activeModeOverride = undefined;
                  activeAutonomyLevel = undefined;
                  pendingLineScopeConfirm = null;
                  io.setModeOverride(undefined);
                  pendingShellContext.length = 0;
                  io.setSessionId(id);
                },
                getTheme: io.getTheme,
                setTheme: (nextTheme) => { themeId = nextTheme; io.setThemeId(nextTheme); },
                onModeChanged: async (nextMode) => {
                  const mappedAutonomy = permissionModeToAutonomyLevel(nextMode);
                  const prevMode = activeModeOverride;
                  const prevAutonomy = activeAutonomyLevel;
                  const prevIoMode = io.getModeOverride();
                  if (prevIoMode !== undefined) {
                    try {
                      await activeClient.call('session.setOverrides', {
                        sessionId: io.getSessionId(),
                        permissionMode: nextMode,
                        autonomyLevel: mappedAutonomy,
                      });
                      activeModeOverride = nextMode;
                      io.setModeOverride(nextMode);
                    } catch (err) {
                      activeModeOverride = prevMode;
                      activeAutonomyLevel = prevAutonomy;
                      io.setModeOverride(prevIoMode);
                      throw err;
                    }
                  }
                  activeAutonomyLevel = mappedAutonomy;
                  io.setAutonomyLevel(mappedAutonomy, nextMode);
                },
                onAutonomyChanged: async (nextLvl, nextMode) => {
                  const prevMode = activeModeOverride;
                  const prevAutonomy = activeAutonomyLevel;
                  const prevIoMode = io.getModeOverride();
                  if (prevIoMode !== undefined) {
                    try {
                      await activeClient.call('session.setOverrides', {
                        sessionId: io.getSessionId(),
                        permissionMode: nextMode,
                        autonomyLevel: nextLvl,
                      });
                      activeModeOverride = nextMode;
                      io.setModeOverride(nextMode);
                    } catch (err) {
                      activeModeOverride = prevMode;
                      activeAutonomyLevel = prevAutonomy;
                      io.setModeOverride(prevIoMode);
                      throw err;
                    }
                  }
                  activeAutonomyLevel = nextLvl;
                  io.setAutonomyLevel(nextLvl, nextMode);
                },
                pushUndoPrompt: (p) => { undoStack.push(p); },
                popUndoPrompt: () => undoStack.pop(),
                openPalette: io.openPalette,
                openWorkspaceModal: io.openWorkspaceModal,
                clearScreen: io.clearTranscript,
                onPluginsReloaded: async () => {
                  await io.refreshTools?.();
                },
                listHosts: () => hostController.refreshFromClusterRoutes(),
                switchHost: (target) => switchInteractiveHost(target, async (nextSid) => {
                  activeModeOverride = undefined;
                  activeAutonomyLevel = undefined;
                  pendingShellContext.length = 0;
                  io.resetHostState?.();
                  io.setModeOverride(undefined);
                  if (nextSid) {
                    activeSessionId = nextSid;
                    io.setSessionId(nextSid);
                  }
                  await io.refreshTools?.();
                }),
                refreshStatus: () => {},
                exit: () => io.exitTui(),
              }),
            });
          } catch (err) {
            io.errOut(`Error: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
          } finally {
            activeConfirmDirectSshExec = prevConfirm;
          }
        },
        ...(parsed.prompt?.trim()
          ? { initialPrompt: parsed.prompt.trim() }
          : {}),
        onSessionChanged: (id) => {
          activeSessionId = id;
          activeModeOverride = undefined;
          activeAutonomyLevel = undefined;
          pendingShellContext.length = 0;
        },
        onModeOverrideChanged: (mode) => {
          activeModeOverride = mode;
        },
        onAutonomyLevelChanged: (level) => {
          activeAutonomyLevel = level;
        },
      });
      return 0;
    }

    const inlineAccessible = Boolean(parsed.accessible || isDumbTerm);
    const stripInlineColor = Boolean(parsed.noColor || process.env['NO_COLOR'] || isDumbTerm);
    const inlineViewport = new InlineViewportRenderer({
      write: out,
      accessible: inlineAccessible,
      ...(isDumbTerm ? { syncedOutput: false } : {}),
    });
    const onInlineImage =
      !inlineAccessible && !parsed.noColor
        ? (payload: InlineImagePayload): void => {
            inlineViewport.clearInline();
            emitToolResultImages([payload], out, { accessible: false });
          }
        : undefined;
    const mdStream = new StreamingMarkdownRenderer(() => getEffectiveTheme(themeId), undefined, {
      accessible: inlineAccessible,
      inlineImages: false,
      ...(onInlineImage ? { onInlineImage } : {}),
    });
    const writeInline = (chunk: string): void => {
      if (!chunk) return;
      if (inlineAccessible) {
        const clean = sanitizeTerminalPlainText(chunk);
        if (!clean) return;
        // Preserve inline prompts without a trailing newline (e.g. accessible picker prompt)
        if (!chunk.endsWith('\n')) {
          out(clean);
          return;
        }
        const lines = clean.replace(/\r\n?/g, '\n').split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
        inlineViewport.commitLines(lines);
      } else {
        const clean = stripInlineColor ? stripAllAnsi(chunk) : stripDangerousAnsi(chunk);
        if (!clean) return;
        if (!chunk.endsWith('\n')) {
          out(clean);
          return;
        }
        const lines = clean.replace(/\r\n?/g, '\n').split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
        inlineViewport.commitLines(lines);
      }
    };
    const writeInlineErr = (chunk: string): void => {
      if (!chunk) return;
      if (inlineAccessible) {
        errOut(sanitizeTerminalPlainText(chunk));
      } else {
        errOut(stripInlineColor ? stripAllAnsi(chunk) : stripDangerousAnsi(chunk));
      }
    };

    const getInlineAutonomyLevel = (): AutonomyLevel => {
      const st = activeClient.getState();
      const effectiveMode = activeModeOverride ?? st.permissionMode;
      if (activeAutonomyLevel && autonomyLevelToPermissionMode(activeAutonomyLevel) === effectiveMode) {
        return activeAutonomyLevel;
      }
      if (activeModeOverride !== undefined) {
        return permissionModeToAutonomyLevel(activeModeOverride);
      }
      return st.autonomyLevel ?? permissionModeToAutonomyLevel(effectiveMode);
    };

    const printStatus = (): void => {
      if (parsed.quiet) return;
      const st = activeClient.getState();
      const s = st.sessions.find((x) => x.id === activeSessionId) ?? session;
      writeInline(
        renderStatusBar(
          {
            driverId: s.driverId,
            model: s.model,
            permissionMode: activeModeOverride ?? st.permissionMode,
            autonomyLevel: getInlineAutonomyLevel(),
            themeId,
            gitBranch: s.branchName,
            activeFleetCount: st.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length,
            pendingApprovals: st.approvals.filter((a) => a.sessionId === activeSessionId).length,
            queuedCount: (st.queuedBySession[activeSessionId] ?? []).length,
          },
          getEffectiveTheme(),
        ),
      );
    };

    if (!parsed.quiet && !inlineAccessible) {
      const cols = Math.max(40, process.stdout.columns ?? 92);
      const splashLines = renderSplashAnsi(cols, {
        workingDir: cwd,
        model: session.model ?? 'default',
        provider: session.driverId,
        toolCount: liveToolCount,
        lastSessionId: prevSession?.id,
        version: CLI_VERSION,
        noColor: stripInlineColor,
        isLightTheme: isLightTuiTheme(getEffectiveTheme()),
      });
      out(`${splashLines.join('\n')}\n\n`);
    } else if (inlineAccessible && !parsed.quiet) {
      writeInline(`GoodVibes v4 (${CLI_VERSION}) — Accessible screen-reader mode\n`);
    }
    printStatus();
    if (agentPaneOpen) {
      const f = await activeClient.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {});
      writeInline(renderAgentCockpitPane(true, f.nodes, { approvals: snapshot.approvals, theme: getEffectiveTheme() }));
    }

    const INLINE_DATA_IMAGE_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]{16,})/g;
    const inlineDeltaDedup = new StreamingDeltaDeduplicator();
    const activeTools = new Map<string, { label: string; startedAt: number }>();
    let streamedRawTurn = false;
    let inlineTurnActive = false;
    let pendingInlineUsage: string | null = null;
    const flushPendingInlineUsage = (): void => {
      if (!pendingInlineUsage) return;
      const usageLine = pendingInlineUsage;
      pendingInlineUsage = null;
      writeInline(usageLine);
    };
    const pendingPluginPrompts: ParsedPluginPromptEvent[] = [];
    const approvalShownAtById = new Map<string, number>();
    const renderPendingApprovalsForActiveSession = (): void => {
      const pending = activeClient.getState().approvals.filter((a) => a.sessionId === activeSessionId);
      if (pending.length === 0) return;
      const theme = getEffectiveTheme();
      const now = Date.now();
      for (const a of pending) {
        if (!approvalShownAtById.has(a.id)) {
          approvalShownAtById.set(a.id, now);
        }
        writeInline(renderApprovalCard(a, theme));
      }
    };
    let repaintPromptFn: (() => void) | null = null;
    const unsubInlineEvents = activeClient.subscribeEvents((rawEnv) => {
      const env = inlineDeltaDedup.process(rawEnv);
      if (!env) return;
      const pluginNotify = parsePluginNotifyEvent(env.event);
      if (pluginNotify) {
        writeInline(`\n${formatPluginNotifyLine(pluginNotify)}\n`);
        repaintPromptFn?.();
        return;
      }
      const pluginPrompt = parsePluginPromptEvent(env.event);
      if (pluginPrompt) {
        if (!pendingPluginPrompts.some((p) => p.promptId === pluginPrompt.promptId)) {
          pendingPluginPrompts.push(pluginPrompt);
          if (pendingPluginPrompts.length === 1) {
            writeInline(`\n${formatPluginPromptLines(pluginPrompt)}\n`);
            repaintPromptFn?.();
          }
        }
        return;
      }
      if (env.event.type === 'settings.updated') {
        if (activeModeOverride === undefined) {
          activeAutonomyLevel = undefined;
        }
        return;
      }
      if (env.sessionId && env.sessionId !== activeSessionId) return;
      const theme = getEffectiveTheme();
      if (env.event.type === 'turn.started') {
        activeTools.clear();
        streamedRawTurn = false;
        inlineTurnActive = true;
        pendingInlineUsage = null;
        mdStream.reset();
      } else if (env.event.type === 'turn.thinking_delta') {
        inlineTurnActive = true;
        if (parsed.verbose) writeInline(stripAllAnsi(env.event.delta));
      } else if (env.event.type === 'turn.delta') {
        inlineTurnActive = true;
        streamedRawTurn = true;
        const rendered = mdStream.push(env.event.delta);
        if (rendered) writeInline(rendered);
      } else if (env.event.type === 'turn.tool_call') {
        inlineTurnActive = true;
        const flushed = mdStream.flush();
        if (flushed) writeInline(flushed);
        activeTools.set(env.event.tool.callId, { label: env.event.tool.label, startedAt: env.event.tool.startedAt });
        writeInline(`\n${renderToolCard(env.event.tool, theme)}`);
      } else if (env.event.type === 'turn.tool_result') {
        const prev = activeTools.get(env.event.callId);
        activeTools.delete(env.event.callId);
        writeInline(renderToolCard({
          callId: env.event.callId,
          toolName: env.event.callId,
          label: prev?.label ?? env.event.callId,
          status: env.event.status,
          detail: env.event.detail,
          error: env.event.error,
          startedAt: prev?.startedAt ?? env.event.finishedAt,
          finishedAt: env.event.finishedAt,
        }, theme));
        // Inline non-accessible mode is the safe surface for raw Kitty/iTerm2 tool-result images
        const rawDetail = env.event.detail ?? '';
        if (!inlineAccessible && !parsed.noColor && rawDetail.includes('data:image/')) {
          const imgs: Array<{ readonly mediaType: string; readonly base64: string; readonly alt: string }> = [];
          INLINE_DATA_IMAGE_RE.lastIndex = 0;
          let imgM: RegExpExecArray | null;
          while ((imgM = INLINE_DATA_IMAGE_RE.exec(rawDetail)) !== null) {
            imgs.push({ mediaType: imgM[1]!, base64: imgM[2]!, alt: prev?.label ?? env.event.callId });
          }
          if (imgs.length > 0) {
            inlineViewport.clearInline();
            emitToolResultImages(imgs, out, { accessible: false });
          }
        }
      } else if (env.event.type === 'approval.requested') {
        approvalShownAtById.set(env.event.approval.id, Date.now());
        writeInline(renderApprovalCard(env.event.approval, theme));
        repaintPromptFn?.();
      } else if (env.event.type === 'queue.enqueued') {
        writeInline(renderQueuedTray(activeClient.getState().queuedBySession[activeSessionId] ?? [], theme));
      } else if (env.event.type === 'turn.usage') {
        if (!parsed.quiet) {
          const u = env.event.usage;
          const usageLine = `\n[usage: ${u.inputTokens} in / ${u.outputTokens} out${u.costUsd !== undefined ? ` · $${u.costUsd.toFixed(4)}` : ''}]\n`;
          if (inlineTurnActive) {
            pendingInlineUsage = usageLine;
          } else {
            writeInline(usageLine);
          }
        }
      } else if (env.event.type === 'turn.completed') {
        activeTools.clear();
        if (streamedRawTurn) {
          const tail = mdStream.flush();
          if (tail) writeInline(tail);
          else writeInline('\n');
        } else if (env.event.content) {
          writeInline(
            `${renderMarkdownAnsi(env.event.content, theme, undefined, {
              accessible: inlineAccessible,
              inlineImages: false,
              ...(onInlineImage ? { onInlineImage } : {}),
            })}\n`,
          );
        } else {
          writeInline('\n');
        }
        streamedRawTurn = false;
        inlineTurnActive = false;
        mdStream.reset();
        flushPendingInlineUsage();
        printStatus();
        repaintPromptFn?.();
      } else if (env.event.type === 'turn.cancelled') {
        activeTools.clear();
        const tail = mdStream.flush();
        if (tail) writeInline(tail);
        streamedRawTurn = false;
        inlineTurnActive = false;
        mdStream.reset();
        flushPendingInlineUsage();
        writeInline('\n[Turn cancelled]\n');
        repaintPromptFn?.();
      } else if (env.event.type === 'turn.failed') {
        activeTools.clear();
        const tail = mdStream.flush();
        if (tail) writeInline(tail);
        streamedRawTurn = false;
        inlineTurnActive = false;
        mdStream.reset();
        flushPendingInlineUsage();
        writeInlineErr(`\nError: ${stripAllAnsi(env.event.error)}\n`);
        repaintPromptFn?.();
      }
    });

    // Render & seed grace-window timestamps for any pre-existing pending approvals on the active
    // session (e.g., `--resume`, `--continue`, or attaching to a session already waiting approval)
    renderPendingApprovalsForActiveSession();

    // If a positional prompt was passed to `goodvibes "<prompt>"`, dispatch it right away!
    if (parsed.prompt?.trim()) {
      let promptToSend = parsed.prompt.trim();
      if (parsed.sshTarget) {
        if (/(?:^|\s)@[A-Za-z0-9._/-]+/.test(promptToSend)) {
          writeInlineErr('Local @file expansion is disabled while --ssh is active; ask the model to read remote files instead.\n');
        }
      } else {
        const expanded = expandAtFileMentions(promptToSend, cwd);
        for (const w of expanded.warnings) writeInlineErr(`${w}\n`);
        promptToSend = expanded.expanded;
      }
      await activeClient.call('turn.send', { sessionId: activeSessionId, content: promptToSend });
    }

    await new Promise<void>((resolveLoop) => {
      let rlClosed = false;
      let loopResolved = false;
      let modalActive = false;
      let pendingYoloConfirmUntil = 0;
      let pendingAccessibleLineResolver: ((line: string | null) => void) | null = null;
      const queuedAccessibleLines: string[] = [];
      let processingAccessibleLine = false;

      const completer = createInlineLineCompleter({ cwd, commands, slashMap, sshActive: Boolean(parsed.sshTarget) });

      // In `--accessible` or `TERM=dumb` mode, disable Node readline terminal/ANSI output so screen readers
      // and dumb terminals never receive cursor-left/clear-line escape sequences.
      const rl = createInterface({
        input: options.stdin ?? process.stdin,
        ...(inlineAccessible ? { terminal: false } : { output: process.stdout, prompt: 'gv> ', completer }),
        history: [...persistedHistory],
        historySize: 500,
      });
      const safePrompt = (): void => {
        if (rlClosed || modalActive) return;
        if (inlineAccessible) {
          writeInline('gv> ');
        } else {
          rl.prompt(true);
        }
      };
      repaintPromptFn = safePrompt;

      const readAccessibleLine = (): Promise<string | null> => {
        if (queuedAccessibleLines.length > 0) {
          return Promise.resolve(queuedAccessibleLines.shift()!);
        }
        if (rlClosed) {
          return Promise.resolve(null);
        }
        return new Promise<string | null>((resolve) => {
          pendingAccessibleLineResolver = resolve;
          rl.resume();
        });
      };

      const rawInvokePicker = options.pickerImpl ?? runInteractivePicker;
      const invokePicker: typeof runInteractivePicker = (pickerOpts) => {
        if (!inlineAccessible) {
          inlineViewport.clearInline();
        }
        return rawInvokePicker({
          ...pickerOpts,
          out: inlineAccessible ? writeInline : out,
          ...(options.stdin ? { stdin: options.stdin } : {}),
          ...(inlineAccessible ? { readLine: readAccessibleLine } : {}),
        });
      };

      const runWithModalPaused = async <T>(fn: () => Promise<T>): Promise<T> => {
        if (modalActive) return fn();
        modalActive = true;
        if (inlineAccessible) {
          try {
            return await fn();
          } finally {
            modalActive = false;
          }
        }
        // Clear any stray partial line (e.g. from Ctrl+P) BEFORE detaching readline's stdin keypress listeners
        try { rl.write(null, { ctrl: true, name: 'u' }); } catch { /* ignore */ }
        rl.pause();
        const savedKeypress = process.stdin.isTTY
          ? (process.stdin.rawListeners('keypress') as Array<(...args: unknown[]) => void>)
          : [];
        if (process.stdin.isTTY) {
          process.stdin.removeAllListeners('keypress');
        }
        try {
          return await fn();
        } finally {
          modalActive = false;
          if (!rlClosed) {
            if (process.stdin.isTTY) {
              for (const listener of savedKeypress) {
                process.stdin.on('keypress', listener as (...args: unknown[]) => void);
              }
            }
            rl.resume();
            safePrompt();
          }
        }
      };

      const liveHistory: string[] = [...persistedHistory];

      const openInlineWorkspaceSummary = async (
        kind: WorkspaceModalKind,
        opts?: WorkspaceModalOptions,
      ): Promise<void> => {
        if (kind === 'context') {
          const msgs = activeClient.getState().messagesBySession[activeSessionId] ?? [];
          const totalChars = msgs.reduce((a, m) => a + m.content.length, 0);
          writeInline(`Context Inspector: ${msgs.length} message(s), ~${Math.ceil(totalChars / 4)} tokens.\n`);
        } else if (kind === 'compaction') {
          const res = await activeClient.call<{ snapshots?: Array<{ snapshotId: string; trigger: string; messagesBefore: number; messagesAfter: number }> }>('compaction.snapshots', { sessionId: activeSessionId }).catch(() => ({ snapshots: [] }));
          const snaps = res.snapshots ?? [];
          writeInline(snaps.length === 0
            ? 'Compaction History: no snapshots recorded yet.\n'
            : `Compaction History (${snaps.length}):\n${snaps.map((s) => `  - ${sanitizeDisplayText(s.snapshotId)} [${sanitizeDisplayText(s.trigger)}] ${s.messagesBefore}→${s.messagesAfter} msgs`).join('\n')}\n`);
        } else if (kind === 'changes') {
          if (parsed.sshTarget) {
            writeInline('Local Git changes/diff are disabled while --ssh is active (run `!git status` or `!git diff` for the remote repository).\n');
            return;
          }
          const st = await activeClient.call<{ branch: string; totalAdditions: number; totalDeletions: number; files: Array<{ path: string; additions: number; deletions: number }> }>('git.status', { cwd }).catch(() => null);
          if (!st) {
            writeInline('Git status unavailable.\n');
          } else {
            writeInline(`Branch: ${sanitizeDisplayText(st.branch)} (+${st.totalAdditions} / -${st.totalDeletions})\n`);
            for (const f of st.files) writeInline(`  ${sanitizeDisplayText(f.path)} (+${f.additions}/-${f.deletions})\n`);
          }
        } else if (kind === 'bookmarks') {
          const store = new BookmarkStore(join(dataDir, 'bookmarks.json'), join(dataDir, 'saved-blocks'));
          const items = store.list();
          writeInline(items.length === 0
            ? 'Bookmarks: none saved yet.\n'
            : `Bookmarks (${items.length}):\n${items.map((b) => `  - ${sanitizeDisplayText(b.label)} [${sanitizeDisplayText(b.key)}]${b.savedPath ? ` (${sanitizeDisplayText(b.savedPath)})` : ''}`).join('\n')}\n`);
        } else if (kind === 'mcp') {
          if (parsed.sshTarget) {
            writeInline('Local MCP servers are disabled while --ssh remote-only isolation is active.\n');
            return;
          }
          const mcpRes = await activeClient.call<{ servers?: Array<{ id: string; transport?: string; toolCount?: number }> }>('mcp.servers.list', {}).catch(() => ({ servers: [] }));
          const list = mcpRes.servers ?? [];
          writeInline(list.length === 0
            ? 'MCP Workspace: no servers configured.\n'
            : `MCP Workspace (${list.length}):\n${list.map((s) => `  - ${sanitizeDisplayText(s.id)} (${sanitizeDisplayText(s.transport ?? 'stdio')}) · ${s.toolCount ?? 0} tools`).join('\n')}\n`);
        } else if (kind === 'model') {
          await runWithModalPaused(async () => {
            const catRes = await activeClient.call<{
              models: Array<{ id: string; provider: string; displayName?: string; available: boolean }>;
            }>('models.catalog', {}).catch(() => null);
            let modelItems: PickerItem[] = [];
            if (catRes && Array.isArray(catRes.models) && catRes.models.length > 0) {
              modelItems = catRes.models.map((m) => ({
                id: m.id,
                label: m.id,
                category: m.available ? `${m.provider} ✓` : m.provider,
                ...(m.displayName && m.displayName !== m.id ? { detail: m.displayName } : {}),
              }));
            } else {
              const provRes = await activeClient.call<{ providers: Array<{ id: string; displayName?: string; name?: string; configured: boolean; defaultModels?: readonly string[] }> }>('providers.list', {}).catch(() => ({ providers: [] }));
              modelItems = provRes.providers.flatMap((p) => {
                const label = p.displayName ?? p.name;
                return (p.defaultModels ?? []).map((m) => ({
                  id: m,
                  label: m,
                  category: p.configured ? `${p.id} ✓` : p.id,
                  ...(label ? { detail: label } : {}),
                }));
              });
            }
            const picked = await invokePicker({
              title: 'Model Workspace',
              items: modelItems,
              placeholder: 'Filter models (e.g. gpt-5, claude, gemini, ollama)...',
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: inlineAccessible,
            });
            if (picked) {
              await activeClient.call('session.update', { sessionId: activeSessionId, model: picked.id });
              await activeClient.call('settings.set', { key: 'model.default', value: picked.id }).catch(() => {});
              printStatus();
              writeInline(`Session model set to "${sanitizeDisplayText(picked.id)}".\n`);
            }
          });
        } else if (kind === 'settings') {
          writeInline('Settings: use /settings get <key> or /settings set <key> <value>, or run without --inline for the interactive Settings modal.\n');
        } else if (kind === 'autonomy') {
          const res = await activeClient.call<{ level: string; spec: { label: string; description: string } }>('autonomy.get', {}).catch(() => null);
          writeInline(res ? `Autonomy: ${res.spec.label} (${res.level}) — ${res.spec.description}\n` : 'Autonomy: use /autonomy <off|low|medium|high|max|yolo>.\n');
        } else if (kind === 'theme') {
          const lines = getAllTuiThemes(dataDir).map((t) => `  ${sanitizeDisplayText(t.id).padEnd(18)} ${sanitizeDisplayText(t.name)}`);
          writeInline(`Themes (plus "system" / "auto"):\n${lines.join('\n')}\n`);
        } else if (kind === 'sessions') {
          const sessions = activeClient.getState().sessions;
          writeInline(sessions.length === 0 ? 'No sessions found.\n' : `Sessions:\n${sessions.slice(0, 20).map((s) => `  ${s.id === activeSessionId ? '▸' : ' '} ${sanitizeDisplayText(s.id)} [${sanitizeDisplayText(s.driverId)}] ${sanitizeDisplayText(s.title)}`).join('\n')}\n`);
        } else if (kind === 'modules') {
          if (parsed.sshTarget) {
            writeInline('Opt-in modules are disabled while --ssh remote-only isolation is active.\n');
            return;
          }
          const res = await activeClient.call<{ modules: Array<{ id: string; name: string; enabled: boolean }> }>('modules.list', {}).catch(() => ({ modules: [] }));
          writeInline(`Modules:\n${res.modules.map((m) => `  [${m.enabled ? 'on ' : 'off'}] ${sanitizeDisplayText(m.id)} — ${sanitizeDisplayText(m.name)}`).join('\n')}\n`);
        } else if (kind === 'help') {
          const helpCmd = slashMap.get('help');
          if (helpCmd) await helpCmd.run(['all'], buildCmdContext());
        } else if (kind === 'setup') {
          writeInline('Onboarding & Setup: use /model, /driver, /autonomy, /theme, or /settings (or run without --inline for the full-screen wizard).\n');
        } else {
          const cmdName =
            kind === 'checkpoints'
              ? 'checkpoint'
              : kind === 'permissions' && opts?.initialTab === 'exposure'
                ? 'exposure'
                : kind;
          const cmd = slashMap.get(cmdName);
          if (cmd) {
            const fallbackArgs =
              kind === 'checkpoints'
                ? ['list']
                : kind === 'permissions' && opts?.initialTab === 'never-run'
                  ? ['never-run', 'list']
                  : opts?.initialQuery
                    ? [opts.initialQuery]
                    : [];
            await cmd.run(fallbackArgs, { ...buildCmdContext(), openWorkspaceModal: undefined });
          }
        }
      };

      const buildCmdContext = (): SlashCommandContext => ({
        client: activeClient,
        sessionId: activeSessionId,
        projectId: activeProjectId,
        cwd,
        dataDir,
        sshActive: Boolean(parsed.sshTarget),
        nextCheckpointNum: () => ++checkpointCounter,
        write: writeInline,
        toggleAgentPane: () => { agentPaneOpen = !agentPaneOpen; return agentPaneOpen; },
        setSessionId: (id) => {
          activeSessionId = id;
          activeModeOverride = undefined;
          activeAutonomyLevel = undefined;
          pendingLineScopeConfirm = null;
          pendingShellContext.length = 0;
          streamedRawTurn = false;
          inlineTurnActive = false;
          pendingInlineUsage = null;
          activeTools.clear();
          inlineDeltaDedup.reset();
          mdStream.reset();
          renderPendingApprovalsForActiveSession();
        },
        getTheme: () => getEffectiveTheme(),
        setTheme: (nextTheme) => { themeId = nextTheme; },
        onModeChanged: async (nextMode) => {
          const mappedAutonomy = permissionModeToAutonomyLevel(nextMode);
          const prevMode = activeModeOverride;
          const prevAutonomy = activeAutonomyLevel;
          if (prevMode !== undefined) {
            try {
              await activeClient.call('session.setOverrides', {
                sessionId: activeSessionId,
                permissionMode: nextMode,
                autonomyLevel: mappedAutonomy,
              });
              activeModeOverride = nextMode;
            } catch (err) {
              activeModeOverride = prevMode;
              activeAutonomyLevel = prevAutonomy;
              throw err;
            }
          }
          activeAutonomyLevel = mappedAutonomy;
        },
        onAutonomyChanged: async (nextLvl, nextMode) => {
          const prevMode = activeModeOverride;
          const prevAutonomy = activeAutonomyLevel;
          if (prevMode !== undefined) {
            try {
              await activeClient.call('session.setOverrides', {
                sessionId: activeSessionId,
                permissionMode: nextMode,
                autonomyLevel: nextLvl,
              });
              activeModeOverride = nextMode;
            } catch (err) {
              activeModeOverride = prevMode;
              activeAutonomyLevel = prevAutonomy;
              throw err;
            }
          }
          activeAutonomyLevel = nextLvl;
        },
        openPalette: openCommandPaletteModal,
        openWorkspaceModal: openInlineWorkspaceSummary,
        onPluginsReloaded: async () => {
          await activeClient.call<{ tools?: unknown[] }>('tools.list', {}).catch(() => null);
        },
        listHosts: () => hostController.refreshFromClusterRoutes(),
        switchHost: (target) => switchInteractiveHost(target, async (nextSid) => {
          // Clear host-scoped prompts and streaming/tool state without sending Host A's prompt cancels to Host B.
          pendingPluginPrompts.length = 0;
          approvalShownAtById.clear();
          activeModeOverride = undefined;
          activeAutonomyLevel = undefined;
          pendingShellContext.length = 0;
          streamedRawTurn = false;
          inlineTurnActive = false;
          pendingInlineUsage = null;
          activeTools.clear();
          inlineDeltaDedup.reset();
          mdStream.reset();
          if (nextSid) {
            buildCmdContext().setSessionId(nextSid);
          } else {
            renderPendingApprovalsForActiveSession();
          }
          await activeClient.call<{ tools?: unknown[] }>('tools.list', {}).catch(() => null);
        }),
        clearScreen: () => {
          inlineViewport.clearInline();
          if (!inlineAccessible) out('\x1b[2J\x1b[H');
        },
        pushUndoPrompt: (p) => { undoStack.push(p); },
        popUndoPrompt: () => undoStack.pop(),
        refreshStatus: printStatus,
        exit: () => {
          rlClosed = true;
          queuedAccessibleLines.length = 0;
          if (pendingAccessibleLineResolver) {
            const resolve = pendingAccessibleLineResolver;
            pendingAccessibleLineResolver = null;
            resolve(null);
          }
          rl.close();
        },
      });

      activeConfirmDirectSshExec = async (summary: string): Promise<boolean> => {
        const choice = await runWithModalPaused(async () => {
          writeInline('\n');
          return invokePicker({
            title: `SSH Policy Ask: ${summary}`,
            items: [
              { id: 'deny', label: 'Deny — cancel remote SSH command', category: 'Safe' },
              { id: 'allow', label: 'Allow — run once on remote host', category: 'Confirm' },
            ],
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
        });
        return choice?.id === 'allow';
      };

      const openCommandPaletteModal = async (): Promise<void> => {
        const pickedAction = await runWithModalPaused<
          { kind: 'run'; cmd: SlashCommandDef }
          | { kind: 'prefill'; text: string }
          | { kind: 'execLine'; line: string }
          | null
        >(async () => {
          const modalItems: PickerItem[] = [
            { id: '__modal:model', label: 'Model Workspace', category: 'Modal', detail: 'Choose from configured provider models' },
            { id: '__modal:autonomy', label: 'Autonomy Level Dial', category: 'Modal', detail: AUTONOMY_LEVELS.join(' · ') },
            { id: '__modal:driver', label: 'Switch Harness / Driver', category: 'Modal', detail: 'Native, Claude Code, Codex, OpenCode, Muse, ACP' },
            { id: '__modal:mode', label: 'Switch Permission Mode', category: 'Modal', detail: PERMISSION_MODES.join(' · ') },
            { id: '__modal:effort', label: 'Set Reasoning Effort', category: 'Modal', detail: REASONING_EFFORTS.join(' · ') },
            { id: '__modal:context', label: 'Context Inspector', category: 'Modal', detail: 'Inspect token budget and active messages' },
            { id: '__modal:compaction', label: 'Compaction Preview & History', category: 'Modal', detail: 'Inspect compaction snapshots' },
            { id: '__modal:diff', label: 'Changes & Diff Review', category: 'Modal', detail: 'Inspect working tree diff' },
            { id: '__modal:bookmarks', label: 'Bookmarks & Saved Blocks', category: 'Modal', detail: 'List saved transcript bookmarks' },
            { id: '__modal:mcp', label: 'MCP Workspace', category: 'Modal', detail: 'Configured MCP servers & tools' },
            { id: '__modal:sessions', label: 'Switch Session / Branch', category: 'Modal', detail: 'Interactive session & branch picker' },
            { id: '__modal:theme', label: 'Choose Terminal Theme', category: 'Modal', detail: 'Bundled + custom themes' },
            { id: '__modal:modules', label: 'Toggle Opt-In Modules', category: 'Modal', detail: 'Enable or disable platform modules' },
            { id: '__modal:fleet', label: 'Toggle Fleet & Approvals Cockpit', category: 'Modal', detail: 'Active subagents & pending approvals' },
            { id: '__modal:setup', label: 'Onboarding Wizard (/setup)', category: 'Modal', detail: 'Configure providers, harness, autonomy, and theme' },
            { id: '__modal:shortcuts', label: 'Keyboard Shortcuts', category: 'Help', detail: 'View key shortcuts' },
            ...commands.filter((c) => c.name !== 'menu').map((c) => ({
              id: `cmd:${c.name}`,
              label: `/${c.name}`,
              category: c.category,
              detail: c.summary,
            })),
          ];
          writeInline('\n');
          const picked = await invokePicker({
            title: 'GoodVibes Command Palette & Modals',
            items: modalItems,
            placeholder: 'Type to search actions, modals, modules...',
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (!picked) return null;
          if (picked.id === '__modal:context') { await openInlineWorkspaceSummary('context'); return null; }
          if (picked.id === '__modal:compaction') { await openInlineWorkspaceSummary('compaction'); return null; }
          if (picked.id === '__modal:bookmarks') { await openInlineWorkspaceSummary('bookmarks'); return null; }
          if (picked.id === '__modal:mcp') { await openInlineWorkspaceSummary('mcp'); return null; }
          if (picked.id === '__modal:setup') { await openInlineWorkspaceSummary('setup'); return null; }
          if (picked.id === '__modal:shortcuts') {
            writeInline('Shortcuts: Ctrl+K Palette · Ctrl+R History · Shift+Tab Autonomy · Ctrl+O/F2 Fleet · y/a/w/n Approvals\n');
            return null;
          }
          if (picked.id === '__modal:autonomy') {
            const lvlPicked = await invokePicker({
              title: 'Set Autonomy Level',
              items: AUTONOMY_LEVELS.map((lvl) => ({
                id: lvl,
                label: lvl === 'yolo' ? 'YOLO!' : lvl === 'off' ? 'off (plan-only)' : lvl,
                category: 'Autonomy',
                detail: `maps to ${autonomyLevelToPermissionMode(lvl)}`,
              })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: inlineAccessible,
            });
            if (lvlPicked) {
              const nextLvl = lvlPicked.id as AutonomyLevel;
              if (nextLvl === 'yolo') {
                const confirmYolo = await invokePicker({
                  title: 'Confirm YOLO! Autonomy (skips confirmations; never-run still enforced)',
                  items: [
                    { id: 'cancel', label: 'Cancel — keep current autonomy level', category: 'Safe' },
                    { id: 'confirm', label: 'Enable YOLO! autonomy', category: 'Confirm' },
                  ],
                  theme: getEffectiveTheme(),
                  out: writeInline,
                  accessible: inlineAccessible,
                });
                if (!confirmYolo || confirmYolo.id !== 'confirm') {
                  writeInline('Cancelled YOLO! autonomy switch.\n');
                  return null;
                }
              }
              const prevAutonomy = activeAutonomyLevel;
              const prevMode = activeModeOverride;
              try {
                const res = await activeClient.call<{ level?: AutonomyLevel; permissionMode?: PermissionMode } | null>('autonomy.set', { level: nextLvl });
                const appliedLvl = res?.level ?? nextLvl;
                const appliedMode = res?.permissionMode ?? autonomyLevelToPermissionMode(appliedLvl);
                if (activeModeOverride !== undefined) {
                  await activeClient.call('session.setOverrides', {
                    sessionId: activeSessionId,
                    permissionMode: appliedMode,
                    autonomyLevel: appliedLvl,
                  });
                  activeModeOverride = appliedMode;
                }
                activeAutonomyLevel = appliedLvl;
                printStatus();
                const clampedNote = appliedLvl !== nextLvl ? ` (clamped by policy from "${nextLvl}")` : '';
                writeInline(`Autonomy set to "${appliedLvl}" (${appliedMode})${clampedNote}.\n`);
              } catch (err) {
                activeAutonomyLevel = prevAutonomy;
                activeModeOverride = prevMode;
                printStatus();
                writeInline(`Failed to set autonomy to "${nextLvl}": ${err instanceof Error ? err.message : String(err)}\n`);
              }
            }
            return null;
          }
          if (picked.id === '__modal:model') {
            await openInlineWorkspaceSummary('model');
            return null;
          }
          if (picked.id === '__modal:driver') {
            if (parsed.sshTarget) {
              writeInline('Driver switching is locked to "native" while --ssh is active (external harnesses run tools locally).\n');
              return null;
            }
            const dPicked = await invokePicker({
              title: 'Switch Session Harness / Driver',
              items: DRIVER_IDS.filter((id) => id !== 'antigravity').map((id) => ({
                id,
                label: id,
                category: 'Harness',
                detail: id === 'native' ? 'Default GoodVibes Native engine' : `External CLI harness (${id})`,
              })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: inlineAccessible,
            });
            if (dPicked) {
              await activeClient.call('session.update', { sessionId: activeSessionId, driverId: dPicked.id as DriverId });
              await activeClient.call('settings.set', { key: 'drivers.default', value: dPicked.id }).catch(() => {});
              printStatus();
              writeInline(`Session driver set to "${dPicked.id}".\n`);
            }
            return null;
          }
          if (picked.id === '__modal:mode') {
            const modePicked = await invokePicker({
              title: 'Switch Permission Mode',
              items: PERMISSION_MODES.map((m) => ({
                id: m,
                label: m,
                category: 'Mode',
                detail: m === 'yolo' ? 'Skips confirmations (never-run still enforced)' : m === 'jev-decides' ? 'System One decision model' : m,
              })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: inlineAccessible,
            });
            if (modePicked) {
              const nextMode = modePicked.id as PermissionMode;
              if (nextMode === 'yolo') {
                const confirmYolo = await invokePicker({
                  title: 'Confirm YOLO Mode (skips confirmations; never-run still enforced)',
                  items: [
                    { id: 'cancel', label: 'Cancel — keep current permission mode', category: 'Safe' },
                    { id: 'confirm', label: 'Enable YOLO mode', category: 'Confirm' },
                  ],
                  theme: getEffectiveTheme(),
                  out: writeInline,
                  accessible: inlineAccessible,
                });
                if (!confirmYolo || confirmYolo.id !== 'confirm') {
                  writeInline('Cancelled YOLO mode switch.\n');
                  return null;
                }
              }
              const prevAutonomy = activeAutonomyLevel;
              const prevMode = activeModeOverride;
              try {
                const modeRes = await activeClient.call<{ mode?: PermissionMode } | null>('permissions.setMode', { mode: nextMode });
                const appliedMode = modeRes?.mode ?? nextMode;
                const appliedAutonomy = permissionModeToAutonomyLevel(appliedMode);
                if (activeModeOverride !== undefined) {
                  await activeClient.call('session.setOverrides', {
                    sessionId: activeSessionId,
                    permissionMode: appliedMode,
                    autonomyLevel: appliedAutonomy,
                  });
                  activeModeOverride = appliedMode;
                }
                activeAutonomyLevel = appliedAutonomy;
                printStatus();
                const clampedNote = appliedMode !== nextMode ? ` (clamped by policy from "${nextMode}")` : '';
                writeInline(`Permission mode set to "${appliedMode}"${clampedNote}.\n`);
              } catch (err) {
                activeAutonomyLevel = prevAutonomy;
                activeModeOverride = prevMode;
                printStatus();
                writeInline(`Failed to set permission mode to "${nextMode}": ${err instanceof Error ? err.message : String(err)}\n`);
              }
            }
            return null;
          }
          if (picked.id === '__modal:effort') {
            const effPicked = await invokePicker({
              title: 'Set Reasoning Effort',
              items: REASONING_EFFORTS.map((e) => ({ id: e, label: e, category: 'Effort' })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: inlineAccessible,
            });
            if (effPicked) {
              await activeClient.call('settings.set', { key: 'model.reasoningEffort', value: effPicked.id });
              writeInline(`Reasoning effort set to "${effPicked.id}".\n`);
            }
            return null;
          }
          if (picked.id === '__modal:diff') {
            const diffCmd = slashMap.get('diff');
            return diffCmd ? { kind: 'run', cmd: diffCmd } : null;
          }
          if (picked.id === '__modal:fleet') {
            const fleetCmd = slashMap.get('fleet');
            return fleetCmd ? { kind: 'run', cmd: fleetCmd } : null;
          }
          if (picked.id === '__modal:sessions') {
            const sessions = activeClient.getState().sessions;
            const sPicked = await invokePicker({
              title: 'Switch Session / Branch',
              items: sessions.map((s) => ({ id: s.id, label: s.title, category: s.driverId, detail: `${s.id} (${s.status})` })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: inlineAccessible,
            });
            if (sPicked) {
              const detail = await activeClient.loadSessionDetail(sPicked.id);
              const targetSess = detail?.session
                ?? activeClient.getState().sessions.find((s) => s.id === sPicked.id)
                ?? sessions.find((s) => s.id === sPicked.id);
              if (parsed.sshTarget && (!targetSess || targetSess.driverId !== 'native')) {
                const driverLabel = targetSess ? `"${sanitizeDisplayText(targetSess.driverId)}"` : 'unknown';
                writeInline(`Refused switching to session "${sanitizeDisplayText(sPicked.id)}" (driver ${driverLabel}) while --ssh is active: only "native" sessions are permitted.\n`);
                return null;
              }
              buildCmdContext().setSessionId(sPicked.id);
              printStatus();
            }
            return null;
          }
          if (picked.id === '__modal:theme') {
            const tPicked = await invokePicker({
              title: 'Choose Terminal Theme',
              items: [
                { id: 'auto', label: 'Auto (System / OSC Palette)', category: 'Theme', detail: 'auto' },
                ...getAllTuiThemes(dataDir).map((t) => ({ id: t.id, label: t.name, category: 'Theme', detail: t.id })),
              ],
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: inlineAccessible,
            });
            if (tPicked) {
              themeId = tPicked.id;
              await activeClient.call('settings.set', { key: 'display.theme', value: tPicked.id }).catch(() => {});
              printStatus();
              writeInline(`Terminal theme set to "${tPicked.id}".\n`);
            }
            return null;
          }
          if (picked.id === '__modal:modules') {
            if (parsed.sshTarget) {
              writeInline('Refused toggling opt-in modules while --ssh remote-only isolation is active.\n');
              return null;
            }
            const modRes = await activeClient.call<{ modules: Array<{ id: string; name: string; enabled: boolean; builtIn: boolean }> }>('modules.list', {});
            const mPicked = await invokePicker({
              title: 'Toggle Opt-In Module',
              items: modRes.modules.filter((m) => !m.builtIn).map((m) => ({
                id: m.id,
                label: `${m.enabled ? '[on ]' : '[off]'} ${m.name}`,
                category: 'Module',
                detail: m.id,
              })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: inlineAccessible,
            });
            if (mPicked) {
              const targetMod = modRes.modules.find((m) => m.id === mPicked.id);
              if (targetMod) {
                await activeClient.call('modules.setEnabled', { moduleId: targetMod.id, enabled: !targetMod.enabled });
                writeInline(`${targetMod.enabled ? 'Disabled' : 'Enabled'} module "${targetMod.id}".\n`);
              }
            }
            return null;
          }
          if (picked.id.startsWith('cmd:')) {
            const cmdName = picked.id.slice(4);
            const cmd = slashMap.get(cmdName);
            if (!cmd) return null;
            if (PARAMETERIZED_SLASH_COMMANDS.has(cmd.name)) {
              if (inlineAccessible) {
                const prefix = `/${cmd.name} `;
                writeInline(`Arguments for ${prefix.trim()} (blank to cancel): `);
                const argLine = await readAccessibleLine();
                if (argLine === null || !argLine.trim()) {
                  writeInline('Cancelled.\n');
                  return null;
                }
                return { kind: 'execLine', line: `${prefix}${argLine.trim()}` };
              }
              return { kind: 'prefill', text: `/${cmd.name} ` };
            }
            return { kind: 'run', cmd };
          }
          return null;
        });
        if (pickedAction?.kind === 'run') {
          await pickedAction.cmd.run([], buildCmdContext());
          if (!inlineAccessible) safePrompt();
        } else if (pickedAction?.kind === 'execLine') {
          await executeSharedInteractiveLine(pickedAction.line, {
            out: writeInline,
            errOut: writeInlineErr,
            getSessionId: () => activeSessionId,
            getApprovalShownAt: (id) => approvalShownAtById.get(id),
            markApprovalShown: (id, at) => { approvalShownAtById.set(id, at); },
            onApprovalResolved: (id) => { approvalShownAtById.delete(id); },
            buildContext: buildCmdContext,
          });
          if (!inlineAccessible) safePrompt();
        } else if (pickedAction?.kind === 'prefill' && !inlineAccessible) {
          rl.write(pickedAction.text);
        }
      };

      const openHistorySearchModal = async (): Promise<void> => {
        const pickedAction = await runWithModalPaused<{ kind: 'prefill' | 'execLine'; line: string } | null>(async () => {
          writeInline('\n');
          const picked = await invokePicker({
            title: 'Reverse History Search (Ctrl+R)',
            items: liveHistory.slice(0, 100).map((h, i) => ({ id: String(i), label: h, category: 'History' })),
            placeholder: 'Search previous prompts & commands...',
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (!picked) return null;
          const cleanLine = stripAllAnsi(picked.label).replace(/[\r\n]+/g, ' ');
          if (inlineAccessible) {
            writeInline(`Selected history: ${cleanLine}\nRun this line? (y/N): `);
            const confirm = await readAccessibleLine();
            if (confirm && /^(y|yes)$/i.test(confirm.trim())) {
              return { kind: 'execLine', line: cleanLine };
            }
            writeInline('Cancelled.\n');
            return null;
          }
          return { kind: 'prefill', line: cleanLine };
        });
        if (pickedAction?.kind === 'execLine') {
          await executeSharedInteractiveLine(pickedAction.line, {
            out: writeInline,
            errOut: writeInlineErr,
            getSessionId: () => activeSessionId,
            getApprovalShownAt: (id) => approvalShownAtById.get(id),
            markApprovalShown: (id, at) => { approvalShownAtById.set(id, at); },
            onApprovalResolved: (id) => { approvalShownAtById.delete(id); },
            buildContext: buildCmdContext,
          });
          if (!inlineAccessible) safePrompt();
        } else if (pickedAction?.kind === 'prefill' && !inlineAccessible) {
          // Load into prompt buffer for inspection/editing before pressing Enter
          rl.write(pickedAction.line);
        }
      };

      const resolvingApprovalIds = new Set<string>();
      const inlineKeyPasteGuard = createPasteBurstGuard();
      let inlineKeypressSeq = 0;
      let pendingInlineScopeConfirm: {
        readonly approvalId: string;
        readonly scope: 'session' | 'workspace';
        readonly armedAt: number;
        readonly expiresAt: number;
      } | null = null;
      // Live keypress shortcuts on interactive TTY (case-sensitive grace-windowed y/a/w/n approval, Shift+Tab w/ 2-step yolo confirm, Ctrl+K/Ctrl+P palette, Ctrl+R history, Ctrl+O/F2 fleet)
      const onKeypress = (ch: string, key?: { name?: string; shift?: boolean; ctrl?: boolean; meta?: boolean }): void => {
        if (rlClosed || modalActive || !key) return;
        inlineKeypressSeq += 1;
        const myKeypressSeq = inlineKeypressSeq;
        const now = Date.now();
        const pasteRes = ch ? trackPasteFloodGuard(inlineKeyPasteGuard, now) : { dispatch: !inlineKeyPasteGuard.suspended, showHintNow: false };
        // Case-sensitive, grace-windowed, paste-burst-protected single-key approval resolution when
        // composer line is empty and no plugin prompt is awaiting input. Persistent scopes (`a`/`w`) require 2-step confirm.
        const pendingApproval = activeClient.getState().approvals.find(
          (a) => a.sessionId === activeSessionId && !resolvingApprovalIds.has(a.id),
        );
        if (pendingApproval && !approvalShownAtById.has(pendingApproval.id)) {
          approvalShownAtById.set(pendingApproval.id, now);
        }
        const exactCh = ch || '';
        const shownAt = pendingApproval ? (approvalShownAtById.get(pendingApproval.id) ?? 0) : 0;
        const graceElapsed = shownAt > 0 && now - shownAt >= 600;
        if (
          pendingApproval
          && graceElapsed
          && pasteRes.dispatch
          && pendingPluginPrompts.length === 0
          && !key.ctrl
          && !key.meta
          && !key.shift
          && (rl.line === '' || rl.line === exactCh)
          && (exactCh === 'y' || exactCh === 'a' || exactCh === 'w' || exactCh === 'n')
        ) {
          // Defer resolution to a microtask so synchronous multi-character paste chunks starting with
          // `y`/`a`/`w`/`n` advance `inlineKeypressSeq` / `rl.line` / `inlineKeyPasteGuard` and cancel it.
          const candidateApproval = pendingApproval;
          queueMicrotask(() => {
            if (
              rlClosed
              || modalActive
              || inlineKeypressSeq !== myKeypressSeq
              || inlineKeyPasteGuard.suspended
              || (rl.line !== '' && rl.line !== exactCh)
              || resolvingApprovalIds.has(candidateApproval.id)
              || activeClient.getState().approvals.every((a) => a.id !== candidateApproval.id || a.sessionId !== activeSessionId)
            ) {
              return;
            }
            if (exactCh === 'a' || exactCh === 'w') {
              const targetScope: 'session' | 'workspace' = exactCh === 'a' ? 'session' : 'workspace';
              const confirmNow = Date.now();
              const curConfirm = pendingInlineScopeConfirm;
              const sameArmed =
                curConfirm !== null
                && curConfirm.approvalId === candidateApproval.id
                && curConfirm.scope === targetScope
                && confirmNow <= curConfirm.expiresAt;
              if (!sameArmed) {
                pendingInlineScopeConfirm = {
                  approvalId: candidateApproval.id,
                  scope: targetScope,
                  armedAt: confirmNow,
                  expiresAt: confirmNow + 5_000,
                };
                rl.write(null, { ctrl: true, name: 'u' });
                writeInline(`\nPress "${exactCh}" again within 5s to confirm persistent ${targetScope} approval for "${sanitizeDisplayText(candidateApproval.toolName)}" (n to deny).\n`);
                safePrompt();
                return;
              }
              if (confirmNow - curConfirm.armedAt < 250) {
                rl.write(null, { ctrl: true, name: 'u' });
                return;
              }
            }
            pendingInlineScopeConfirm = null;
            resolvingApprovalIds.add(candidateApproval.id);
            rl.write(null, { ctrl: true, name: 'u' });
            void activeClient.call('approval.resolve', {
              approvalId: candidateApproval.id,
              approved: exactCh !== 'n',
              ...(exactCh === 'a' ? { scope: 'session' } : exactCh === 'w' ? { scope: 'workspace' } : { scope: 'once' }),
            }).then(() => {
              writeInline(`\nResolved approval ${candidateApproval.id} (${exactCh === 'n' ? 'denied' : 'approved'}).\n`);
              safePrompt();
            }).catch((err) => {
              writeInlineErr(`\nApproval error: ${err instanceof Error ? err.message : String(err)}\n`);
              safePrompt();
            }).finally(() => {
              resolvingApprovalIds.delete(candidateApproval.id);
              approvalShownAtById.delete(candidateApproval.id);
            });
          });
          return;
        }
        if (pendingInlineScopeConfirm) {
          pendingInlineScopeConfirm = null;
        }
        if (key.ctrl && (key.name === 'k' || key.name === 'p')) {
          void openCommandPaletteModal().catch((err) => {
            writeInlineErr(`\nPalette error: ${err instanceof Error ? err.message : String(err)}\n`);
            safePrompt();
          });
          return;
        }
        if (key.ctrl && key.name === 'r') {
          void openHistorySearchModal().catch((err) => {
            writeInlineErr(`\nHistory search error: ${err instanceof Error ? err.message : String(err)}\n`);
            safePrompt();
          });
          return;
        }
        if (key.name === 'tab' && key.shift) {
          const curLevel = getInlineAutonomyLevel();
          const curIdx = AUTONOMY_LEVELS.indexOf(curLevel);
          const nextIdx = (curIdx + 1) % AUTONOMY_LEVELS.length;
          const nextLevel = AUTONOMY_LEVELS[nextIdx]!;
          if (nextLevel === 'yolo' && Date.now() > pendingYoloConfirmUntil) {
            pendingYoloConfirmUntil = Date.now() + 5_000;
            writeInline('\n[Warning] Entering YOLO! autonomy skips confirmations. Press Shift+Tab again within 5s to confirm.\n');
            safePrompt();
            return;
          }
          pendingYoloConfirmUntil = 0;
          const prevAutonomy = activeAutonomyLevel;
          const prevMode = activeModeOverride;
          const applyAutonomy = activeClient
            .call<{ level?: AutonomyLevel; permissionMode?: PermissionMode } | null>('autonomy.set', { level: nextLevel })
            .then(async (res) => {
              const appliedLevel = res?.level ?? nextLevel;
              const appliedMode = res?.permissionMode ?? autonomyLevelToPermissionMode(appliedLevel);
              if (activeModeOverride !== undefined) {
                await activeClient.call('session.setOverrides', {
                  sessionId: activeSessionId,
                  permissionMode: appliedMode,
                  autonomyLevel: appliedLevel,
                });
                activeModeOverride = appliedMode;
              }
              activeAutonomyLevel = appliedLevel;
              return { appliedLevel, appliedMode };
            });
          void applyAutonomy
            .then(({ appliedLevel, appliedMode }) => {
              const clampedNote = appliedLevel !== nextLevel ? ` (clamped by policy from ${nextLevel})` : '';
              writeInline(`\n[Autonomy cycled to ${appliedLevel} (${appliedMode})${clampedNote}]\n`);
              printStatus();
              safePrompt();
            })
            .catch((err) => {
              activeAutonomyLevel = prevAutonomy;
              activeModeOverride = prevMode;
              writeInlineErr(`\nAutonomy switch error: ${err instanceof Error ? err.message : String(err)}\n`);
              printStatus();
              safePrompt();
            });
        } else if ((key.ctrl && key.name === 'o') || key.name === 'f2') {
          agentPaneOpen = !agentPaneOpen;
          void activeClient.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {})
            .then((f) => {
              writeInline(`\n${renderAgentCockpitPane(agentPaneOpen, f.nodes, { approvals: activeClient.getState().approvals, theme: getEffectiveTheme() })}`);
              safePrompt();
            })
            .catch(() => {});
        }
      };
      if (process.stdin.isTTY && !inlineAccessible) {
        emitKeypressEvents(process.stdin, rl);
        process.stdin.on('keypress', onKeypress);
      }

      // Redact sensitive slash command args immediately in readline history and persist
      rl.on('history', (history) => {
        if (history[0]) {
          const clean = redactCommandLineForHistory(history[0], slashMap);
          history[0] = clean;
          liveHistory.unshift(clean);
          if (liveHistory.length > 500) liveHistory.length = 500;
        }
      });

      const onSigint = (): void => {
        if (modalActive) {
          if (inlineAccessible && pendingAccessibleLineResolver) {
            const resolve = pendingAccessibleLineResolver;
            pendingAccessibleLineResolver = null;
            writeInline('\n[Cancelled]\n');
            resolve(null);
          }
          return;
        }
        const st = activeClient.getState();
        const cur = st.sessions.find((s) => s.id === activeSessionId);
        if (cur?.status === 'running' || cur?.status === 'waiting_approval' || Boolean(cur?.activeTurnId)) {
          void activeClient.call('turn.cancel', { sessionId: activeSessionId }).catch(() => {});
          writeInline('\n[Interrupted active turn]\n');
          safePrompt();
        } else {
          rl.close();
        }
      };
      const onSigterm = (): void => { rl.close(); };
      const onSighup = (): void => { rl.close(); };

      rl.on('SIGINT', onSigint);
      process.on('SIGINT', onSigint);
      process.on('SIGTERM', onSigterm);
      process.on('SIGHUP', onSighup);

      const processTuiLine = async (line: string): Promise<void> => {
        if (pendingPluginPrompts.length > 0) {
          const activePrompt = pendingPluginPrompts[0]!;
          const parsedAnswer = parsePluginPromptAnswer(activePrompt, line);
          if (parsedAnswer.invalidReason) {
            writeInline(`${parsedAnswer.invalidReason}\n`);
            safePrompt();
            return;
          }
          pendingPluginPrompts.shift();
          try {
            await activeClient.call('plugins.respondPrompt', {
              promptId: activePrompt.promptId,
              ...(parsedAnswer.cancelled ? { cancelled: true } : { value: parsedAnswer.value, cancelled: false }),
            });
            writeInline(parsedAnswer.cancelled ? '[Cancelled plugin prompt]\n' : '[Responded to plugin prompt]\n');
          } catch (err) {
            writeInlineErr(`Plugin prompt response failed: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
          }
          if (pendingPluginPrompts.length > 0) {
            writeInline(`\n${formatPluginPromptLines(pendingPluginPrompts[0]!)}\n`);
          }
          safePrompt();
          return;
        }
        try {
          await executeSharedInteractiveLine(line, {
            out: writeInline,
            errOut: writeInlineErr,
            getSessionId: () => activeSessionId,
            buildContext: buildCmdContext,
            getApprovalShownAt: (id) => approvalShownAtById.get(id),
            markApprovalShown: (id, at) => { approvalShownAtById.set(id, at); },
            onApprovalResolved: (id) => { approvalShownAtById.delete(id); },
          });
        } catch (err) {
          writeInlineErr(`Error: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
        }
        safePrompt();
      };

      let lineChain: Promise<void> = Promise.resolve();
      const finishLoop = (): void => {
        if (loopResolved) return;
        loopResolved = true;
        unsubInlineEvents();
        while (pendingPluginPrompts.length > 0) {
          const unanswered = pendingPluginPrompts.shift()!;
          void activeClient.call('plugins.respondPrompt', { promptId: unanswered.promptId, cancelled: true }).catch(() => {});
        }
        process.stdin.off('keypress', onKeypress);
        rl.off('SIGINT', onSigint);
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
        process.off('SIGHUP', onSighup);
        try { saveCliHistory(dataDir, liveHistory, slashMap); } catch { /* ignore history write errors */ }
        resolveLoop();
      };
      const drainAccessibleLines = (): void => {
        if (!inlineAccessible) return;
        if (processingAccessibleLine || pendingAccessibleLineResolver) return;
        const next = queuedAccessibleLines.shift();
        if (next === undefined) {
          if (rlClosed) void lineChain.finally(finishLoop);
          return;
        }
        processingAccessibleLine = true;
        lineChain = lineChain
          .then(() => processTuiLine(next))
          .catch((err) => {
            writeInlineErr(`Error: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
          })
          .finally(() => {
            processingAccessibleLine = false;
            if (queuedAccessibleLines.length > 0 && !pendingAccessibleLineResolver) {
              drainAccessibleLines();
            } else if (rlClosed && queuedAccessibleLines.length === 0) {
              finishLoop();
            }
          });
      };
      rl.on('line', (line) => {
        if (inlineAccessible) {
          if (pendingAccessibleLineResolver) {
            const resolve = pendingAccessibleLineResolver;
            pendingAccessibleLineResolver = null;
            resolve(line);
            return;
          }
          queuedAccessibleLines.push(line);
          drainAccessibleLines();
          return;
        }
        lineChain = lineChain
          .then(() => processTuiLine(line))
          .catch((err) => {
            writeInlineErr(`Error: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
            safePrompt();
          });
      });
      rl.on('close', () => {
        rlClosed = true;
        if (pendingAccessibleLineResolver) {
          const resolve = pendingAccessibleLineResolver;
          pendingAccessibleLineResolver = null;
          resolve(null);
        }
        if (inlineAccessible) {
          if (!processingAccessibleLine && queuedAccessibleLines.length === 0) {
            void lineChain.finally(finishLoop);
          }
        } else {
          void lineChain.finally(finishLoop);
        }
      });
      safePrompt();
    });
    return 0;
    } finally {
      hostController.dispose();
      if (sshClient) {
        try { await sshClient.close(); } catch { /* ignore */ }
      }
    }
  } finally {
    const hasTransientCleanup =
      transientRuleIds.length > 0
      || priorConfigToRestore.size > 0
      || overrideSessionToRestore !== null;
    if (client) {
      let cleanupClient: GoodVibesClient | null = null;
      let ownsCleanupClient = false;
      if (hasTransientCleanup) {
        if (isStillOnBootstrapHost() && client.getState().connection === 'connected') {
          cleanupClient = client;
        } else if (bootstrapHostWsUrl) {
          // Never mutate a foreign peer host with the original host's transient rules/config/overrides,
          // and recover when the main client disconnected (e.g. `goodvibes run` with `reconnect: false`):
          // reconnect briefly to the original bootstrap host to restore cleanly instead.
          const candidate = new GoodVibesClient({
            wsUrl: bootstrapHostWsUrl,
            token: bootstrapHostToken,
            reconnect: false,
            compact: true,
          });
          const connected = await candidate.connect().then(() => true).catch(() => false);
          if (connected) {
            cleanupClient = candidate;
            ownsCleanupClient = true;
          } else {
            candidate.disconnect();
          }
        }
      }
      const cleanupFailures: string[] = [];
      if (cleanupClient) {
        try {
          for (const ruleId of transientRuleIds) {
            await cleanupClient.call('permissions.rules.revoke', { id: ruleId }).catch(() => {
              cleanupFailures.push(`revoke transient rule ${ruleId}`);
            });
          }
          const configEntries = [...priorConfigToRestore.entries()].reverse();
          for (const [key, prior] of configEntries) {
            if (!prior.exists) {
              await cleanupClient.call('settings.delete', { key }).catch(() => {
                cleanupFailures.push(`delete transient config "${key}"`);
              });
            } else {
              await cleanupClient.call('settings.set', { key, value: prior.value }).catch(() => {
                cleanupFailures.push(`restore config "${key}"`);
              });
            }
          }
          if (overrideSessionToRestore) {
            if (overrideSessionToRestore.previous) {
              await cleanupClient.call('session.setOverrides', {
                sessionId: overrideSessionToRestore.sessionId,
                replace: true,
                ...(overrideSessionToRestore.previous.permissionMode ? { permissionMode: overrideSessionToRestore.previous.permissionMode } : {}),
                ...(overrideSessionToRestore.previous.autonomyLevel ? { autonomyLevel: overrideSessionToRestore.previous.autonomyLevel } : {}),
                ...(overrideSessionToRestore.previous.reasoningEffort ? { reasoningEffort: overrideSessionToRestore.previous.reasoningEffort } : {}),
                ...(overrideSessionToRestore.previous.systemPrompt ? { systemPrompt: overrideSessionToRestore.previous.systemPrompt } : {}),
              }).catch(() => {
                cleanupFailures.push(`restore session overrides on ${overrideSessionToRestore!.sessionId}`);
              });
            } else {
              await cleanupClient.call('session.setOverrides', { sessionId: overrideSessionToRestore.sessionId, clear: true }).catch(() => {
                cleanupFailures.push(`clear session overrides on ${overrideSessionToRestore!.sessionId}`);
              });
            }
          }
        } finally {
          if (ownsCleanupClient) {
            cleanupClient.disconnect();
          }
        }
      } else if (hasTransientCleanup && !embeddedDaemon) {
        cleanupFailures.push('could not reconnect to daemon to restore transient CLI overrides/rules/config');
      }
      if (cleanupFailures.length > 0 && !embeddedDaemon) {
        errOut(`Warning: Failed to clean up transient CLI overrides on daemon: ${stripAllAnsi(cleanupFailures.join('; '))}\n`);
      }
      client.disconnect();
    }
    try {
      if (embeddedDaemon) await embeddedDaemon.stop();
    } finally {
      if (ephemeralStandaloneDir) rmSync(ephemeralStandaloneDir, { recursive: true, force: true });
    }
  }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg = redactLocalText(rawMsg);
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
    } else {
      errOut(`Error: ${stripAllAnsi(msg)}\n`);
    }
    return 1;
  }
}
