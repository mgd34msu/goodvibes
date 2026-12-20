import { resolve } from 'node:path';
import { resolveGoodVibesV4Home } from '@goodvibes/daemon';
import { redactLocalText } from '@goodvibes/redaction';
import {
  cleanupCliDaemonSession,
  connectCliDaemonSession,
  createDaemonSessionLifecycleState,
  handleDaemonRelayAndGuards,
} from './cli/cmd-daemon-relay.ts';
import {
  handleEarlyCliCommands,
  handleOfflineImportAndDoctorCommands,
} from './cli/cmd-import-doctor.ts';
import { runInteractiveCliSession } from './cli/cmd-interactive.ts';
import {
  handleConnectedMcpCommand,
  handlePreDaemonMcpAndPluginCommand,
  tryInvokePluginSlashCommand,
  type CliRunOptions,
} from './cli/cmd-mcp.ts';
import { prepareSessionAndMaybeRunHeadless } from './cli/cmd-run.ts';
import { emitUsageError, parseCliArgs } from './cli-args.ts';
import { prepareHeadlessIntakeAndPrompt } from './cli-headless.ts';
import { handleDaemonManagementCommand } from './cli-management-commands.ts';
import { handleExtendedSubcommand } from './subcommands.ts';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';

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
  loadCliHistory,
  saveCliHistory,
} from './tui-helpers.ts';
export { tryInvokePluginSlashCommand, type CliRunOptions };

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

    const earlyResult = await handleEarlyCliCommands({ parsed, options, cwd, out, errOut });
    if (earlyResult.kind === 'exit') return earlyResult.exitCode;
    parsed = earlyResult.parsed;

    const preMcpExit = await handlePreDaemonMcpAndPluginCommand({ parsed, options, cwd, dataDir, out, errOut });
    if (preMcpExit !== null) return preMcpExit;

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

    const offlineExit = await handleOfflineImportAndDoctorCommands({ parsed, options, cwd, dataDir, out, errOut });
    if (offlineExit !== null) return offlineExit;

    const daemonRelayExit = await handleDaemonRelayAndGuards({ parsed, options, cwd, dataDir, out, errOut });
    if (daemonRelayExit !== null) return daemonRelayExit;

    const lifecycle = createDaemonSessionLifecycleState();

    try {
      const { wsUrl, token, switchableClient, activeClient, snapshot } = await connectCliDaemonSession({
        parsed,
        options,
        dataDir,
        lifecycle,
      });

      if (parsed.command === 'mcp') {
        return await handleConnectedMcpCommand({
          parsed,
          options,
          cwd,
          dataDir,
          client: activeClient,
          wsUrl,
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

      const sessionResult = await prepareSessionAndMaybeRunHeadless({
        parsed,
        options,
        cwd,
        dataDir,
        wsUrl,
        activeClient,
        snapshot,
        lifecycle,
        intakePrep,
        out,
        errOut,
      });
      if (sessionResult.kind === 'exit') return sessionResult.exitCode;

      return await runInteractiveCliSession({
        options,
        parsed,
        cwd,
        dataDir,
        wsUrl,
        token,
        switchableClient,
        activeClient,
        snapshot,
        lifecycle,
        project: sessionResult.project,
        session: sessionResult.session,
        activeAutonomyLevel: sessionResult.activeAutonomyLevel,
        activeModeOverride: sessionResult.activeModeOverride,
        out,
        errOut,
      });
    } finally {
      await cleanupCliDaemonSession(lifecycle, errOut);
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
