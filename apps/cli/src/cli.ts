import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface, emitKeypressEvents } from 'node:readline';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type DriverId,
  type EventEnvelope,
  type FleetNodeRecord,
  type PermissionMode,
  type ReasoningEffort,
  type RiskClass,
  type SessionRecord,
  type ShellSnapshot,
  type TurnUsage,
} from '@goodvibes/contracts';
import { resolveGoodVibesNextHome, startDaemon, type DaemonOptions, type RunningDaemon } from '@goodvibes/daemon';
import { acpConnectionParty, createAcpStdioHost } from '@goodvibes/driver-acp';
import { BUILTIN_PROVIDERS } from '@goodvibes/driver-native';
import { importFromV3 } from '@goodvibes/import-v3';
import { EventSink } from '@goodvibes/kernel';
import { PolicyGate } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace, launchDetachedCommand, runContained } from '@goodvibes/sandbox';
import { createBuiltinCoreTools, McpStdioServer, stopAllBackgroundProcesses, ToolRegistry } from '@goodvibes/tools-core';
import {
  buildSlashCommandMap,
  CORE_SLASH_COMMANDS,
  createBuiltinSlashCommands,
  defineCommand,
  redactCommandLineForHistory,
  type SlashCommandContext,
  type SlashCommandDef,
} from './commands.ts';
import { generateServiceConfig, handleExtendedSubcommand, handleServiceSubcommand } from './subcommands.ts';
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
import {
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
import {
  CURSOR_MARKER,
  extractCursorMarkerPosition,
  InlineViewportRenderer,
  sanitizeTerminalPlainText,
} from './tui/accessible.ts';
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
import { expandAtFileMentions, loadCliHistory, saveCliHistory } from './tui-helpers.ts';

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

export const CLI_VERSION = '4.0.0-alpha.1';

export type CliCommand =
  | 'tui'
  | 'run'
  | 'daemon'
  | 'web'
  | 'acp'
  | 'status'
  | 'doctor'
  | 'setup'
  | 'auth'
  | 'service'
  | 'providers'
  | 'drivers'
  | 'sessions'
  | 'fleet'
  | 'modules'
  | 'mcp'
  | 'secrets'
  | 'config'
  | 'work'
  | 'pair'
  | 'remote'
  | 'open'
  | 'memory'
  | 'knowledge'
  | 'skills'
  | 'hooks'
  | 'schedules'
  | 'workflows'
  | 'channels'
  | 'tailscale'
  | 'ssh'
  | 'cluster'
  | 'browser'
  | 'ci'
  | 'support-bundle'
  | 'plugin'
  | 'import-v3'
  | 'completion'
  | 'version'
  | 'help';

const SUBCOMMAND_ALIASES: Readonly<Record<string, CliCommand>> = {
  tui: 'tui',
  run: 'run',
  exec: 'run',
  daemon: 'daemon',
  serve: 'daemon',
  web: 'web',
  acp: 'acp',
  status: 'status',
  doctor: 'doctor',
  setup: 'setup',
  auth: 'auth',
  service: 'service',
  providers: 'providers',
  models: 'providers',
  drivers: 'drivers',
  sessions: 'sessions',
  ps: 'fleet',
  fleet: 'fleet',
  modules: 'modules',
  mcp: 'mcp',
  secrets: 'secrets',
  config: 'config',
  work: 'work',
  tasks: 'work',
  pair: 'pair',
  remote: 'remote',
  open: 'open',
  memory: 'memory',
  knowledge: 'knowledge',
  skills: 'skills',
  hooks: 'hooks',
  schedules: 'schedules',
  workflows: 'workflows',
  channels: 'channels',
  tailscale: 'tailscale',
  ssh: 'ssh',
  cluster: 'cluster',
  browser: 'browser',
  ci: 'ci',
  'support-bundle': 'support-bundle',
  plugin: 'plugin',
  plugins: 'plugin',
  'import-v3': 'import-v3',
  completion: 'completion',
  version: 'version',
  help: 'help',
};

const MAX_DURATION_MS = 2_147_483_647;

/** Parse a duration string (`500ms`, `30s`, `2m`, `1h`, or bare seconds) into positive integer milliseconds (>= 1, <= 2^31-1). */
export function parseDurationMs(raw: string): number {
  const s = raw.trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s);
  if (!m) throw new Error(`Invalid duration "${raw}" (expected e.g. 500ms, 30s, 2m, 1h)`);
  const val = Number.parseFloat(m[1]!);
  if (!Number.isFinite(val) || val <= 0) throw new Error(`Duration must be > 0 (got "${raw}")`);
  const unit = m[2] ?? 's';
  const rawMs = unit === 'ms' ? val : unit === 'm' ? val * 60_000 : unit === 'h' ? val * 3_600_000 : val * 1_000;
  const rounded = Math.round(rawMs);
  if (rounded < 1) throw new Error(`Duration must be at least 1ms (got "${raw}")`);
  if (rounded > MAX_DURATION_MS) throw new Error(`Duration "${raw}" exceeds maximum supported timeout (~24.8 days)`);
  return rounded;
}

export interface ParsedCliArgs {
  readonly command: CliCommand;
  readonly prompt?: string | undefined;
  readonly subArgs: readonly string[];
  readonly output: 'text' | 'json' | 'stream-json';
  readonly standalone: boolean;
  readonly agentPane: boolean;
  readonly driver?: DriverId | undefined;
  readonly model?: string | undefined;
  readonly effort?: ReasoningEffort | undefined;
  readonly mode?: PermissionMode | undefined;
  readonly answerPermissions?: 'allow' | 'deny' | 'stdin' | undefined;
  readonly cwd?: string | undefined;
  readonly promptFile?: string | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly continueLast?: boolean | undefined;
  readonly forkSession?: boolean | undefined;
  readonly maxTurns?: number | undefined;
  readonly maxBudgetUsd?: number | undefined;
  readonly systemPrompt?: string | undefined;
  readonly allowedTools?: readonly string[] | undefined;
  readonly disallowedTools?: readonly string[] | undefined;
  readonly schema?: string | undefined;
  readonly configOverrides?: readonly { readonly key: string; readonly value: unknown }[] | undefined;
  readonly noColor?: boolean | undefined;
  readonly noAltScreen?: boolean | undefined;
  readonly accessible?: boolean | undefined;
  readonly intakeStatus?: boolean | undefined;
  readonly intakeRetry?: boolean | undefined;
  readonly intakeResume?: boolean | undefined;
  readonly intakeCancel?: boolean | undefined;
  readonly omitAccumulated?: boolean | undefined;
  readonly sshTarget?: string | undefined;
  readonly verbose?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly theme?: string | undefined;
  readonly port?: number | undefined;
  readonly hostname?: string | undefined;
  readonly openBrowser?: boolean | undefined;
  readonly watch?: boolean | undefined;
  readonly sourceDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly showAll?: boolean | undefined;
  readonly wide?: boolean | undefined;
  readonly flat?: boolean | undefined;
  readonly sortBy?: string | undefined;
  readonly strict?: boolean | undefined;
  readonly readStdin?: boolean | undefined;
  readonly helpTarget?: CliCommand | undefined;
  readonly parseError?: string | undefined;
}

/** Strict single-slip detector (adjacent transposition or single doubled character) to catch typos like `stauts` without rejecting valid English prompts (`books`, `works`, `modes`, `states`, `remove`). */
function isOneSlip(candidate: string, target: string): boolean {
  if (candidate === target) return false;
  if (candidate.length === target.length) {
    let diffs = 0;
    let first = -1;
    for (let i = 0; i < candidate.length; i += 1) {
      if (candidate[i] !== target[i]) {
        diffs += 1;
        if (first < 0) first = i;
      }
    }
    if (diffs === 2 && first >= 0 && first + 1 < candidate.length
      && candidate[first] === target[first + 1] && candidate[first + 1] === target[first]) {
      return true;
    }
    return false;
  }
  if (candidate.length === target.length + 1) {
    for (let i = 0; i < candidate.length - 1; i += 1) {
      if (candidate[i] === candidate[i + 1] && candidate.slice(0, i) + candidate.slice(i + 1) === target) {
        return true;
      }
    }
  }
  return false;
}

const COMMAND_HELP_DOCS: Readonly<Record<string, string>> = {
  run: [
    'goodvibes run|exec|-p "<prompt>" — Headless non-interactive turn execution',
    'Flags: --output text|json|stream-json|--json, --omit-accumulated, --timeout <dur>, --max-turns <n>, --max-budget-usd <usd>,',
    '       --schema <json|file>, --mode <mode>|--just-vibes|--yolo, --answer-permissions[=allow|deny|stdin],',
    '       --prompt-file <path|->, --continue|-r|--resume <id>|--fork, --driver <id>, --model <id>, --effort <lvl>,',
    '       --intake-status|--intake-retry|--intake-resume|--intake-cancel,',
    '       --system-prompt <text>, --allowed-tools <csv>, --disallowed-tools <csv>, -c|--config k=v, --standalone',
    'Example: goodvibes run "Summarize git status" --output json --max-turns 5',
  ].join('\n'),
  fleet: [
    'goodvibes ps|fleet [list|inspect <id>|stop <id>|clean|wait <id>] — Inspect and manage active agents & harnesses',
    'Flags: --all (include background services), -w|--wide, --flat, --sort status|label|kind, -q|--quiet, --timeout <dur>, --json',
    'Example: goodvibes ps --wide',
  ].join('\n'),
  doctor: [
    'goodvibes doctor [explain <tool|cmd>|routing|hooks] [--strict] [--json] — Diagnostics & live policy inspection',
    'Examples:',
    '  goodvibes doctor --strict',
    '  goodvibes doctor explain "rm -rf build"',
    '  goodvibes doctor routing',
  ].join('\n'),
  service: [
    'goodvibes service <print|status|check|install|start|stop|restart|uninstall> [systemd|launchd]',
    'Manages the user-level background daemon service.',
  ].join('\n'),
  mcp: [
    'goodvibes mcp [list|serve|import|remove <id>] — Manage MCP servers or expose GoodVibes core tools over MCP stdio',
    'Example: goodvibes mcp serve --mode plan',
  ].join('\n'),
  sessions: [
    'goodvibes sessions [list|show <id>|export <id> [markdown|json]|resume <id>] [--json]',
    'Inspect, export (redacted), or resume persisted WAL SQLite sessions.',
  ].join('\n'),
  auth: [
    'goodvibes auth [status|set <KEY> [<VALUE>|--stdin]|delete <KEY>|login github-copilot|poll github-copilot <codeId>]',
    'Manage encrypted credentials and OAuth device-code sign-in.',
  ].join('\n'),
  secrets: [
    'goodvibes secrets [list|set <KEY> [<VALUE>|--stdin]|delete <KEY>]',
    'Manage AES-256-GCM encrypted secrets in ~/.goodvibes/next/secrets.enc.',
  ].join('\n'),
  remote: [
    'goodvibes remote [discover|pair] | goodvibes pair — Pair mobile/remote devices via single-use QR code',
  ].join('\n'),
  'support-bundle': [
    'goodvibes support-bundle [export [path]|inspect <path>|import <path>] — Export or inspect redacted diagnostic bundles',
  ].join('\n'),
  plugin: [
    'goodvibes plugin <bundles|init|validate|sign|verify|trust> — Manage signed SHA-256 capability bundles and plugin trust',
    '  goodvibes plugin bundles browse <index-url-or-file>',
    '  goodvibes plugin bundles install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]',
    '  goodvibes plugin bundles list | uninstall <id>',
    '  goodvibes plugin init --id <id> [--kind plugin|skill|hook-pack|policy-pack] [--out <dir>]',
    '  goodvibes plugin validate --manifest <path> | --index <path>',
    '  goodvibes plugin sign --dir <dir> --key <ed25519.pem>',
    '  goodvibes plugin verify --dir <dir> --pubkey <ed25519.pub.pem> [--require-code-digests]',
    '  goodvibes plugin trust <id> <untrusted|limited|trusted> [--dir <pluginDir>]',
  ].join('\n'),
};

export function parseCliArgs(argv: readonly string[], defaultAgentPane = false, dataDir?: string): ParsedCliArgs {
  const args = [...argv];
  let command: CliCommand = 'tui';
  let output: ParsedCliArgs['output'] = 'text';
  let printMode = false;
  let explicitPrompt: string | undefined;
  let helpRequested = false;
  let standalone = false;
  let agentPane = defaultAgentPane;
  let driver: DriverId | undefined;
  let model: string | undefined;
  let effort: ReasoningEffort | undefined;
  let mode: PermissionMode | undefined;
  let answerPermissions: 'allow' | 'deny' | 'stdin' | undefined;
  let cwd: string | undefined;
  let promptFile: string | undefined;
  let resumeSessionId: string | undefined;
  let continueLast = false;
  let forkSession = false;
  let maxTurns: number | undefined;
  let maxBudgetUsd: number | undefined;
  let systemPrompt: string | undefined;
  let allowedTools: string[] | undefined;
  let disallowedTools: string[] | undefined;
  let schema: string | undefined;
  const configOverrides: Array<{ readonly key: string; readonly value: unknown }> = [];
  let noColor = false;
  let noAltScreen = false;
  let accessible = false;
  let intakeStatus = false;
  let intakeRetry = false;
  let intakeResume = false;
  let intakeCancel = false;
  let omitAccumulated = false;
  let sshTarget: string | undefined;
  let verbose = false;
  let quiet = false;
  let theme: string | undefined;
  let port: number | undefined;
  let hostname: string | undefined;
  let openBrowser = false;
  let watch = false;
  let sourceDir: string | undefined;
  let timeoutMs: number | undefined;
  let showAll = false;
  let wide = false;
  let flat = false;
  let sortBy: string | undefined;
  let strict = false;
  let readStdin = false;
  const positional: string[] = [];

  const fail = (msg: string): ParsedCliArgs => ({
    command,
    subArgs: [],
    output,
    standalone,
    agentPane,
    parseError: msg,
  });

  let stopFlags = false;
  let firstPosAfterDashDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]!;
    if (stopFlags) {
      if (positional.length === 0) firstPosAfterDashDash = true;
      positional.push(raw);
      continue;
    }
    if (raw === '--') {
      stopFlags = true;
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      helpRequested = true;
      continue;
    }
    if (raw === '--version' || raw === '-V' || raw === '-v') {
      return { command: 'version', subArgs: [], output, standalone, agentPane };
    }
    if (!raw.startsWith('-')) {
      positional.push(raw);
      continue;
    }

    // Forward plugin-specific flags directly into subArgs (keep global --json and --cwd handled below)
    if ((positional[0] === 'plugin' || positional[0] === 'plugins') && raw !== '--json' && raw !== '--cwd' && !raw.startsWith('--cwd=')) {
      positional.push(raw);
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    const assertNoValue = (): void => {
      if (inlineVal !== undefined) throw new Error(`Flag "${flag}" does not accept a value`);
    };
    const takeVal = (): string => {
      if (inlineVal !== undefined) {
        if (inlineVal.length === 0) throw new Error(`Flag "${flag}" requires a non-empty value`);
        return inlineVal;
      }
      const next = args[++i];
      if (next === undefined || next.length === 0) throw new Error(`Flag "${flag}" requires a value`);
      return next;
    };

    try {
      switch (flag) {
        case '--standalone': assertNoValue(); standalone = true; break;
        case '--agent': assertNoValue(); agentPane = true; break;
        case '--continue': assertNoValue(); continueLast = true; break;
        case '--fork': assertNoValue(); forkSession = true; break;
        case '--just-vibes': assertNoValue(); mode = 'just-vibes'; break;
        case '--yolo': assertNoValue(); mode = 'yolo'; break;
        case '--json': assertNoValue(); output = 'json'; break;
        case '--print': assertNoValue(); printMode = true; break;
        case '--no-color': assertNoValue(); noColor = true; break;
        case '--no-alt-screen':
        case '--inline':
          assertNoValue();
          noAltScreen = true;
          break;
        case '--accessible':
          assertNoValue();
          accessible = true;
          noAltScreen = true;
          noColor = true;
          break;
        case '--intake-status':
          assertNoValue();
          intakeStatus = true;
          break;
        case '--intake-retry':
          assertNoValue();
          intakeRetry = true;
          break;
        case '--intake-resume':
          assertNoValue();
          intakeResume = true;
          break;
        case '--intake-cancel':
          assertNoValue();
          intakeCancel = true;
          break;
        case '--omit-accumulated':
          assertNoValue();
          omitAccumulated = true;
          break;
        case '--ssh': {
          const rawSsh = takeVal();
          parseSshTarget(rawSsh);
          sshTarget = rawSsh;
          break;
        }
        case '--verbose': assertNoValue(); verbose = true; break;
        case '--all':
        case '-a':
          assertNoValue();
          showAll = true;
          break;
        case '--watch': assertNoValue(); watch = true; break;
        case '--open': assertNoValue(); openBrowser = true; break;
        case '--hostname':
        case '--host': {
          const h = takeVal().trim();
          if (!h || /[\s/?#@]/.test(h)) {
            return fail(`Invalid --hostname "${h}" (must be a valid hostname or IP address)`);
          }
          hostname = h;
          break;
        }
        case '--wide':
        case '-w':
          assertNoValue();
          wide = true;
          break;
        case '--flat': assertNoValue(); flat = true; break;
        case '--strict': assertNoValue(); strict = true; break;
        case '--stdin': assertNoValue(); readStdin = true; break;
        case '--sort': {
          const s = takeVal().toLowerCase();
          if (s !== 'status' && s !== 'label' && s !== 'kind') {
            return fail(`Invalid --sort "${s}" (expected status, label, or kind)`);
          }
          sortBy = s;
          break;
        }
        case '--quiet':
        case '-q':
          assertNoValue();
          quiet = true;
          break;
        case '--prompt':
        case '-p': {
          explicitPrompt = takeVal();
          printMode = true;
          break;
        }
        case '--output':
        case '-o': {
          const v = takeVal();
          if (v !== 'text' && v !== 'json' && v !== 'stream-json') {
            return fail(`Invalid --output "${v}" (expected text, json, or stream-json)`);
          }
          output = v;
          break;
        }
        case '--driver': {
          const v = takeVal() as DriverId;
          if (!DRIVER_IDS.includes(v)) return fail(`Invalid --driver "${v}" (expected ${DRIVER_IDS.join(', ')})`);
          driver = v;
          break;
        }
        case '--model':
        case '-m':
          model = takeVal();
          break;
        case '--effort': {
          const v = takeVal() as ReasoningEffort;
          if (!REASONING_EFFORTS.includes(v)) return fail(`Invalid --effort "${v}" (expected ${REASONING_EFFORTS.join(', ')})`);
          effort = v;
          break;
        }
        case '--mode': {
          const v = takeVal() as PermissionMode;
          if (!PERMISSION_MODES.includes(v)) return fail(`Invalid --mode "${v}" (expected ${PERMISSION_MODES.join(', ')})`);
          mode = v;
          break;
        }
        case '--answer-permissions': {
          if (inlineVal !== undefined) {
            if (inlineVal !== 'allow' && inlineVal !== 'deny' && inlineVal !== 'stdin') {
              return fail(`Invalid --answer-permissions "${inlineVal}" (expected allow, deny, or stdin)`);
            }
            answerPermissions = inlineVal;
          } else {
            const peek = args[i + 1];
            if (peek === 'allow' || peek === 'deny' || peek === 'stdin') {
              answerPermissions = peek;
              i += 1;
            } else {
              // Bare `--answer-permissions` enables interactive stdin NDJSON approval protocol in stream-json
              answerPermissions = 'stdin';
            }
          }
          break;
        }
        case '--cwd':
        case '--working-dir':
        case '--cd':
        case '-C':
          cwd = takeVal();
          break;
        case '--prompt-file':
          promptFile = takeVal();
          break;
        case '--resume':
        case '-r':
        case '--session':
        case '-s':
          resumeSessionId = takeVal();
          break;
        case '--max-turns': {
          const rawTurns = takeVal();
          if (!/^\d+$/.test(rawTurns)) return fail(`Invalid --max-turns "${rawTurns}" (expected integer 1..500)`);
          const n = Number.parseInt(rawTurns, 10);
          if (n < 1 || n > 500) return fail('Invalid --max-turns (expected integer 1..500)');
          maxTurns = n;
          break;
        }
        case '--max-budget-usd': {
          const rawBudget = takeVal().trim();
          if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(rawBudget)) {
            return fail(`Invalid --max-budget-usd "${rawBudget}" (expected positive USD number)`);
          }
          const num = Number.parseFloat(rawBudget);
          if (!Number.isFinite(num) || num <= 0) return fail(`Invalid --max-budget-usd "${rawBudget}" (expected positive USD number)`);
          maxBudgetUsd = num;
          break;
        }
        case '--system-prompt':
          systemPrompt = takeVal();
          break;
        case '--allowed-tools':
          allowedTools = takeVal().split(',').map((s) => s.trim()).filter(Boolean);
          break;
        case '--disallowed-tools':
          disallowedTools = takeVal().split(',').map((s) => s.trim()).filter(Boolean);
          break;
        case '--schema':
          schema = takeVal();
          break;
        case '--config':
        case '-c': {
          const kv = takeVal();
          const eq = kv.indexOf('=');
          if (eq <= 0) return fail(`Invalid --config "${kv}" (expected key=value)`);
          const key = kv.slice(0, eq).trim();
          if (!key) return fail(`Invalid --config "${kv}" (expected non-empty key=value)`);
          const rawVal = kv.slice(eq + 1);
          let val: unknown = rawVal;
          try { val = JSON.parse(rawVal); } catch { /* plain string */ }
          configOverrides.push({ key, value: val });
          break;
        }
        case '--theme': {
          const val = takeVal().toLowerCase();
          const allowedIds = ['system', 'auto', ...getAllTuiThemes(dataDir ?? resolveGoodVibesNextHome()).map((t) => t.id)];
          if (!allowedIds.includes(val)) {
            return fail(`Invalid --theme "${val}" (expected one of: ${allowedIds.join(', ')})`);
          }
          theme = val;
          break;
        }
        case '--port': {
          const rawPort = takeVal();
          if (!/^\d+$/.test(rawPort)) return fail(`Invalid --port "${rawPort}" (expected integer 0..65535)`);
          const p = Number.parseInt(rawPort, 10);
          if (p < 0 || p > 65535) return fail('Invalid --port (expected 0..65535)');
          port = p;
          break;
        }
        case '--source':
          sourceDir = takeVal();
          break;
        case '--timeout':
          timeoutMs = parseDurationMs(takeVal());
          break;
        default:
          return fail(`Unknown option: "${flag}" (run \`goodvibes --help\` for supported flags)`);
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  const firstPos = positional[0];
  if (printMode) {
    command = 'run';
    if (!firstPosAfterDashDash && (firstPos === 'run' || firstPos === 'exec')) {
      positional.shift();
    }
  } else if (!firstPosAfterDashDash && firstPos && Object.hasOwn(SUBCOMMAND_ALIASES, firstPos)) {
    command = SUBCOMMAND_ALIASES[firstPos]!;
    positional.shift();
  } else if (
    !firstPosAfterDashDash
    && !helpRequested
    && positional.length === 1
    && firstPos
    && firstPos.length >= 4
    && /^[a-z][a-z0-9-]+$/i.test(firstPos)
  ) {
    const candidate = firstPos.toLowerCase();
    let best: { cmd: string; dist: number } | null = null;
    for (const alias of Object.keys(SUBCOMMAND_ALIASES)) {
      if (alias.length < 4) continue;
      if (isOneSlip(candidate, alias)) {
        best = { cmd: alias, dist: 1 };
        break;
      }
    }
    if (best) {
      return fail(`Unknown command "${firstPos}". Did you mean "${best.cmd}"? (Pass \`-- "${firstPos}"\` to send as a prompt.)`);
    }
  }

  if (helpRequested) {
    return {
      command: 'help',
      helpTarget: command !== 'tui' && command !== 'help' ? command : undefined,
      subArgs: positional,
      output,
      standalone,
      agentPane,
    };
  }

  const intakeFlagsUsed = [
    intakeStatus ? '--intake-status' : null,
    intakeRetry ? '--intake-retry' : null,
    intakeResume ? '--intake-resume' : null,
    intakeCancel ? '--intake-cancel' : null,
  ].filter((x): x is string => x !== null);
  if (intakeFlagsUsed.length > 1) {
    return fail(`Cannot combine intake recovery flags: ${intakeFlagsUsed.join(', ')}`);
  }
  if (intakeFlagsUsed.length === 1 && command === 'tui') {
    command = 'run';
  }

  // Strict flag conflict validation (all exit code 2)
  if (continueLast && resumeSessionId) {
    return fail('Cannot combine --continue with --resume/--session');
  }
  const combinedPosPrompt = positional.length > 0 ? positional.join(' ') : undefined;
  const resolvedPrompt = explicitPrompt ?? combinedPosPrompt;
  if (intakeFlagsUsed.length === 1 && (resolvedPrompt !== undefined || promptFile !== undefined)) {
    return fail(`Cannot combine ${intakeFlagsUsed[0]!} with a replacement prompt or --prompt-file`);
  }
  if (command === 'run' && explicitPrompt !== undefined && combinedPosPrompt !== undefined) {
    return fail('Cannot combine -p/--prompt with a positional prompt');
  }
  if (command === 'run' && promptFile !== undefined && resolvedPrompt !== undefined) {
    return fail('Cannot combine --prompt-file with an inline or positional prompt');
  }
  if (answerPermissions === 'stdin' && output !== 'stream-json') {
    return fail('Bare --answer-permissions (stdin protocol) requires --output stream-json');
  }
  if (promptFile === '-' && answerPermissions === 'stdin') {
    return fail('Cannot combine --prompt-file - with bare --answer-permissions (both read stdin)');
  }
  if (sshTarget && command !== 'tui') {
    return fail('--ssh is only valid for interactive TUI sessions');
  }
  if (command !== 'run') {
    const runOnlyUsed = [
      maxTurns !== undefined ? '--max-turns' : null,
      maxBudgetUsd !== undefined ? '--max-budget-usd' : null,
      schema !== undefined ? '--schema' : null,
      promptFile !== undefined ? '--prompt-file' : null,
      answerPermissions !== undefined ? '--answer-permissions' : null,
      allowedTools !== undefined ? '--allowed-tools' : null,
      disallowedTools !== undefined ? '--disallowed-tools' : null,
      omitAccumulated ? '--omit-accumulated' : null,
      ...intakeFlagsUsed,
    ].filter((x): x is string => x !== null);
    if (runOnlyUsed.length > 0) {
      return fail(`Flag(s) ${runOnlyUsed.join(', ')} are only valid with \`goodvibes run\` (or \`-p\` / \`--print\`)`);
    }
  }

  return {
    command,
    prompt: resolvedPrompt,
    subArgs: positional,
    output,
    standalone,
    agentPane,
    driver,
    model,
    effort,
    mode,
    answerPermissions,
    cwd,
    promptFile,
    resumeSessionId,
    continueLast,
    forkSession,
    maxTurns,
    maxBudgetUsd,
    systemPrompt,
    allowedTools,
    disallowedTools,
    schema,
    ...(configOverrides.length > 0 ? { configOverrides } : {}),
    noColor,
    noAltScreen,
    accessible,
    intakeStatus,
    intakeRetry,
    intakeResume,
    intakeCancel,
    omitAccumulated,
    sshTarget,
    verbose,
    quiet,
    theme,
    port,
    hostname,
    openBrowser,
    watch,
    sourceDir,
    timeoutMs,
    showAll,
    wide,
    flat,
    sortBy,
    strict,
    readStdin,
  };
}

// ---------------------------------------------------------------------------
// Daemon Discovery & Connection
// ---------------------------------------------------------------------------

interface DiscoveryFile {
  readonly pid?: number | undefined;
  readonly url?: string | undefined;
  readonly wsUrl: string;
  readonly token: string;
}

async function readLiveDiscovery(dataDir: string): Promise<DiscoveryFile | null> {
  const path = join(dataDir, 'daemon.json');
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DiscoveryFile>;
    if (!parsed.wsUrl || !parsed.token) return null;
    const healthUrl = parsed.url
      ? `${parsed.url.replace(/\/$/, '')}/health`
      : parsed.wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '/health');
    const resp = await fetch(healthUrl, { signal: AbortSignal.timeout(1_500) });
    if (resp.ok) return { pid: parsed.pid, url: parsed.url, wsUrl: parsed.wsUrl, token: parsed.token };
  } catch {
    // Stale discovery file from dead daemon
  }
  return null;
}

function generateShellCompletion(shell: string): string {
  const cmds = Object.keys(SUBCOMMAND_ALIASES).join(' ');
  const flags = '--output --json --omit-accumulated --standalone --driver --model --effort --mode --just-vibes --yolo --prompt --prompt-file --continue --resume --fork --max-turns --max-budget-usd --system-prompt --allowed-tools --disallowed-tools --schema --intake-status --intake-retry --intake-resume --intake-cancel --ssh --accessible --timeout --theme --no-color --no-alt-screen --inline --port --hostname --open --watch --wide --flat --sort --strict --stdin --all --quiet --verbose --help --version';
  if (shell === 'zsh') {
    return `#compdef goodvibes\n_goodvibes() {\n  local -a subcmds=(${cmds})\n  local -a opts=(${flags})\n  _arguments "1:command:(\${subcmds})" "*:arg:(\${opts})"\n}\ncompdef _goodvibes goodvibes\n`;
  }
  if (shell === 'fish') {
    return [
      ...Object.keys(SUBCOMMAND_ALIASES).map((c) => `complete -c goodvibes -n "__fish_use_subcommand" -a "${c}"`),
      'complete -c goodvibes -n "__fish_seen_subcommand_from service" -a "print status check install start stop restart uninstall"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from ps fleet" -a "list inspect stop clean wait"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from mcp" -a "list serve import remove"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from remote" -a "discover pair"',
    ].join('\n') + '\n';
  }
  return `_goodvibes_completions() {\n  local cur="\${COMP_WORDS[COMP_CWORD]}"\n  if [[ $COMP_CWORD -eq 1 ]]; then\n    COMPREPLY=($(compgen -W "${cmds} ${flags}" -- "$cur"))\n  else\n    COMPREPLY=($(compgen -W "${flags} list show export create print status check install start stop restart uninstall serve import remove discover pair inspect clean wait" -- "$cur"))\n  fi\n}\ncomplete -F _goodvibes_completions goodvibes\n`;
}

export interface CliRunOptions {
  readonly argv: readonly string[];
  readonly cwd?: string | undefined;
  readonly openAgentPaneByDefault?: boolean | undefined;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly stdinText?: string | undefined;
  readonly isTty?: boolean | undefined;
  readonly standaloneDaemonOptions?: DaemonOptions | undefined;
}

function emitUsageError(
  message: string,
  output: 'text' | 'json' | 'stream-json',
  out: (s: string) => void,
  errOut: (s: string) => void,
): number {
  if (output === 'json' || output === 'stream-json') {
    out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'usage_error', error: message })}\n`);
  } else {
    errOut(`Error: ${message}\n`);
  }
  return 2;
}

/**
 * Unified GoodVibes v4 CLI entry point (`goodvibes` + `goodvibes-agent` alias).
 */
export async function runCli(options: CliRunOptions): Promise<number> {
  const out = options.stdout ?? ((s: string) => { process.stdout.write(s); });
  const errOut = options.stderr ?? ((s: string) => { process.stderr.write(s); });
  const dataDir = options.standaloneDaemonOptions?.dataDir ?? resolveGoodVibesNextHome();
  let parsed = parseCliArgs(options.argv, options.openAgentPaneByDefault ?? false, dataDir);

  if (parsed.parseError) {
    return emitUsageError(parsed.parseError, parsed.output, out, errOut);
  }

  const cwd = resolve(parsed.cwd ?? options.cwd ?? process.cwd());

  if (parsed.command === 'version') {
    out(`goodvibes ${CLI_VERSION}\n`);
    return 0;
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
    return handleServiceSubcommand(parsed.subArgs, cwd, out, errOut);
  }

  if (parsed.command === 'plugin') {
    return handlePluginSubcommand({
      subArgs: parsed.subArgs,
      cwd,
      dataDir,
      output: parsed.output,
      out,
      errOut,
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
    const tools = new ToolRegistry();
    tools.registerAll(createBuiltinCoreTools());
    const policy = new PolicyGate();
    const mcpMode: PermissionMode = parsed.mode ?? 'ask';
    const validRiskClasses = new Set<RiskClass>(['read', 'write', 'exec', 'network', 'admin']);
    const mcpServer = new McpStdioServer({
      tools,
      workspaceRoot: cwd,
      writeLine: (line) => out(`${line}\n`),
      policyCheck: async (req) => {
        const riskClass: RiskClass = validRiskClasses.has(req.riskClass as RiskClass)
          ? (req.riskClass as RiskClass)
          : 'admin';
        const argsRec = req.args && typeof req.args === 'object' && !Array.isArray(req.args)
          ? (req.args as Record<string, unknown>)
          : {};
        const cmd = typeof argsRec['command'] === 'string' ? argsRec['command'] : undefined;
        const targetPaths: string[] = [];
        for (const k of ['path', 'dir', 'cwd']) {
          const v = argsRec[k];
          if (typeof v === 'string' && v.trim()) targetPaths.push(v);
        }
        const dec = await policy.evaluate({
          sessionId: 'mcp-stdio',
          toolName: req.toolName,
          riskClass,
          summary: `MCP ${req.toolName}`,
          workspaceRoot: cwd,
          mode: mcpMode,
          ...(cmd ? { command: cmd } : {}),
          ...(targetPaths.length > 0 ? { targetPaths } : {}),
        });
        if (dec.action === 'allow' && riskClass === 'network') {
          policy.exposure.record('mcp-stdio', 'mcp', req.toolName);
        }
        return { allowed: dec.action === 'allow', reason: dec.reason };
      },
    });
    try {
      if (options.stdinText !== undefined) {
        for (const line of options.stdinText.split('\n')) {
          if (line.trim()) await mcpServer.handleLine(line);
        }
        return 0;
      }
      let chain: Promise<void> = Promise.resolve();
      await new Promise<void>((resolveMcp) => {
        const rl = createInterface({ input: process.stdin });
        const onSig = (): void => { rl.close(); };
        process.on('SIGINT', onSig);
        process.on('SIGTERM', onSig);
        rl.on('line', (line) => {
          chain = chain.then(() => mcpServer.handleLine(line)).catch(() => {});
        });
        rl.on('close', () => {
          process.off('SIGINT', onSig);
          process.off('SIGTERM', onSig);
          void chain.finally(resolveMcp);
        });
      });
      return 0;
    } finally {
      stopAllBackgroundProcesses();
    }
  }

  if (parsed.command === 'help') {
    const requestedTarget = parsed.helpTarget ?? (parsed.subArgs[0] ? SUBCOMMAND_ALIASES[parsed.subArgs[0].toLowerCase()] : undefined);
    if (requestedTarget) {
      const detail = COMMAND_HELP_DOCS[requestedTarget];
      if (detail) {
        out(`${detail}\n`);
      } else {
        out(`GoodVibes v4 — \`goodvibes ${requestedTarget}\`\nRun \`goodvibes --help\` for full command overview and exit codes.\n`);
      }
      return 0;
    }
    out(
      [
        `GoodVibes v4 (${CLI_VERSION}) — Unified Terminal Coding & Autonomy CLI`,
        '',
        'Usage:',
        '  goodvibes [tui] ["<prompt>"] [--agent] [--standalone] [--driver <id>] [--model <id>] [--theme <name>] [--no-color]',
        '  goodvibes run|exec|-p|--prompt|--print "<prompt>" [--output text|json|stream-json|--json] [--timeout 30s] [--max-turns 20]',
        '                     [--max-budget-usd <num>] [--system-prompt <text>] [--allowed-tools <csv>] [--disallowed-tools <csv>]',
        '                     [--schema <json|file>] [--mode <mode>|--just-vibes|--yolo] [--answer-permissions[=allow|deny|stdin]]',
        '                     [--prompt-file <path|->] [--continue|-r|--resume <id>|--fork] [-c|--config k=v] [--standalone]',
        '  goodvibes daemon|serve [--port 4878]       Start local GoodVibes v4 daemon',
        '  goodvibes web [--port 4878]                Start daemon serving WebUI',
        '  goodvibes acp                              Run GoodVibes as an ACP stdio host for IDEs',
        '  goodvibes mcp [list|serve|import|remove]   Manage MCP servers or run GoodVibes as an MCP stdio server',
        '  goodvibes setup | auth | doctor [explain|routing|hooks] [--strict] | status',
        '  goodvibes service <print|status|check|install|start|stop|restart|uninstall>',
        '  goodvibes providers|models [list|current|use <m>|discover <p>] | drivers | sessions [list|show|export|resume]',
        '  goodvibes ps|fleet [list|inspect|stop|clean|wait] [-w|--wide|--flat|--sort <k>|-q|--all]',
        '  goodvibes modules | secrets [list|set [--stdin]|delete] | config | work [list|show|create]',
        '  goodvibes remote [discover|pair] | pair | support-bundle [export [path]|inspect <path>] | open goodvibes://...',
        '  goodvibes memory | knowledge | skills | hooks | schedules | workflows | channels | tailscale | ssh | cluster | browser | ci',
        '  goodvibes import-v3 [--source ~/.goodvibes] One-way read-only migration from v3',
        '  goodvibes completion <bash|zsh|fish>       Print shell completions',
        '',
        'Interactive TUI Shortcuts: Ctrl+K Palette/Modals · Ctrl+R History · Shift+Tab Mode · Ctrl+O Fleet · !cmd Shell · /help',
        'Exit codes: 0 success, 1 error, 2 invalid usage, 3 unsettled/budget, 124 timeout, 130 cancelled.',
        '',
      ].join('\n'),
    );
    return 0;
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

  // Durable headless intake journal (`~/.goodvibes/next/headless-intake-journal.json`)
  const intakeJournal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));
  const resolveIntakeEndpoint = async (explicitEndpoint?: string): Promise<string> => {
    if (explicitEndpoint) return explicitEndpoint;
    if (!parsed.standalone && parsed.port === undefined && parsed.hostname === undefined) {
      const disc = await readLiveDiscovery(dataDir);
      if (disc) {
        return disc.url ?? disc.wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
      }
    }
    return `http://${parsed.hostname ?? '127.0.0.1'}:${parsed.port ?? 4878}`;
  };
  const buildLocalIntakeBinding = (endpointOverride: string): IntakeBinding =>
    validateIntakeBinding({
      endpoint: endpointOverride,
      projectId: basename(cwd) || 'workspace',
      workspace: cwd,
      principalId: process.env['USER'] ?? process.env['USERNAME'] ?? 'owner',
    });

  if (parsed.intakeStatus) {
    const binding = buildLocalIntakeBinding(await resolveIntakeEndpoint());
    const report = intakeJournal.inspectStatus(binding);
    const failed = report.status === 'invalid' || report.status === 'unavailable';
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: !failed, stopReason: 'completed', intake: report })}\n`);
    } else {
      out(`Intake status: ${report.status} (next=${report.nextStep})${report.record ? ` [request=${report.record.command.requestId}, state=${report.record.state}]` : ''}\n${report.message}\n`);
    }
    return failed ? 1 : 0;
  }

  if (parsed.intakeCancel) {
    const binding = buildLocalIntakeBinding(await resolveIntakeEndpoint());
    const existing = intakeJournal.get(binding);
    if (!existing) {
      return emitUsageError('No pending headless intake record to cancel.', parsed.output, out, errOut);
    }
    intakeJournal.remove(binding, existing.command.requestId, existing.command.inputId);
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: true, stopReason: 'cancelled', cancelled: true, requestId: existing.command.requestId })}\n`);
    } else {
      out(`Cancelled pending headless intake "${existing.command.requestId}".\n`);
    }
    return 0;
  }

  // Validate and read headless prompt BEFORE starting daemon or creating any session
  let resolvedRunPrompt = '';
  let parsedSchemaObj: Record<string, unknown> | undefined;
  let resumedIntakeRecord: NativeIntakeJournalRecord | undefined;
  let resolvedIntakeBinding: IntakeBinding | undefined;
  if (parsed.command === 'run') {
    if (parsed.intakeRetry || parsed.intakeResume) {
      resolvedIntakeBinding = buildLocalIntakeBinding(await resolveIntakeEndpoint());
      let existing: NativeIntakeJournalRecord | undefined;
      try {
        existing = intakeJournal.get(resolvedIntakeBinding);
      } catch (err) {
        return emitUsageError(
          `Cannot load headless intake journal: ${err instanceof Error ? err.message : String(err)}`,
          parsed.output,
          out,
          errOut,
        );
      }
      if (!existing) {
        return emitUsageError(
          `No pending headless intake record found for ${parsed.intakeRetry ? '--intake-retry' : '--intake-resume'}.`,
          parsed.output,
          out,
          errOut,
        );
      }
      if (parsed.intakeRetry && existing.state !== 'captured') {
        return emitUsageError(
          `Intake "${existing.command.requestId}" was already dispatched (state="${existing.state}"). Use --intake-resume to inspect/reconcile or --intake-cancel to clear.`,
          parsed.output,
          out,
          errOut,
        );
      }
      resumedIntakeRecord = existing;
      resolvedRunPrompt = existing.command.text;
      if (!parsed.resumeSessionId && existing.sessionId) {
        parsed = { ...parsed, resumeSessionId: existing.sessionId };
      }
    } else {
      try {
        if (parsed.promptFile) {
          resolvedRunPrompt = parsed.promptFile === '-'
            ? (options.stdinText ?? await new Response(Bun.stdin.stream()).text())
            : readFileSync(resolve(cwd, parsed.promptFile), 'utf8');
        } else {
          resolvedRunPrompt = parsed.prompt ?? '';
        }
      } catch (err) {
        return emitUsageError(
          `Error reading --prompt-file: ${err instanceof Error ? err.message : String(err)}`,
          parsed.output,
          out,
          errOut,
        );
      }
    }
    if (!resolvedRunPrompt.trim()) {
      return emitUsageError(
        '`goodvibes run` requires a prompt or `--prompt-file <path|->`.',
        parsed.output,
        out,
        errOut,
      );
    }
    if (parsed.schema) {
      let schemaText = parsed.schema.trim();
      if (!schemaText.startsWith('{')) {
        try {
          schemaText = readFileSync(resolve(cwd, schemaText), 'utf8').trim();
        } catch (err) {
          return emitUsageError(
            `Error reading --schema file: ${err instanceof Error ? err.message : String(err)}`,
            parsed.output,
            out,
            errOut,
          );
        }
      }
      try {
        const sObj = JSON.parse(schemaText) as unknown;
        if (!sObj || typeof sObj !== 'object' || Array.isArray(sObj)) {
          return emitUsageError('--schema must be a JSON Schema object', parsed.output, out, errOut);
        }
        parsedSchemaObj = sObj as Record<string, unknown>;
      } catch {
        return emitUsageError('Invalid JSON passed to --schema', parsed.output, out, errOut);
      }
      resolvedRunPrompt = `${resolvedRunPrompt}\n\nRespond ONLY with valid JSON conforming to this schema:\n${schemaText}`;
    }
  }

  if (parsed.command === 'import-v3') {
    const sink = new EventSink(join(dataDir, 'goodvibes.db'));
    try {
      const report = importFromV3({ sourceDir: parsed.sourceDir, sink });
      out(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    } finally {
      sink.close();
    }
  }

  if (parsed.command === 'providers' && parsed.standalone && !options.standaloneDaemonOptions) {
    for (const p of BUILTIN_PROVIDERS) {
      out(`${p.id.padEnd(20)} ${p.displayName.padEnd(26)} ${p.defaultModels[0] ?? ''}\n`);
    }
    return 0;
  }

  if (parsed.command === 'doctor') {
    const discovery = await readLiveDiscovery(dataDir);
    const subView = parsed.subArgs[0]?.toLowerCase();
    const configuredProviders = BUILTIN_PROVIDERS.filter((p) => Boolean(
      (p.apiKeyEnv && process.env[p.apiKeyEnv]) || (p.altApiKeyEnv && process.env[p.altApiKeyEnv]),
    )).map((p) => p.id);
    if (subView === 'explain') {
      const targetExpr = parsed.subArgs.slice(1).join(' ').trim();
      if (!targetExpr) {
        return emitUsageError('Usage: goodvibes doctor explain <tool-name | shell-command>', parsed.output, out, errOut);
      }
      const dbPath = join(dataDir, 'goodvibes.db');
      let savedMode: PermissionMode = 'jev-decides';
      let savedNeverRun: Array<{ id: string; pattern: string; label: string }> = [];
      let persistedRules: ReturnType<EventSink['listPermissionRules']> = [];
      if (existsSync(dbPath)) {
        try {
          const sink = new EventSink(dbPath);
          try {
            const rawMode = sink.getSetting<unknown>('permissions.mode', 'jev-decides');
            if (typeof rawMode === 'string' && (PERMISSION_MODES as readonly string[]).includes(rawMode)) {
              savedMode = rawMode as PermissionMode;
            }
            const rawNever = sink.getSetting<unknown>('permissions.neverRun', []);
            if (Array.isArray(rawNever)) {
              savedNeverRun = rawNever.filter(
                (item): item is { id: string; pattern: string; label: string } =>
                  Boolean(item)
                  && typeof item === 'object'
                  && typeof (item as Record<string, unknown>)['pattern'] === 'string'
                  && typeof (item as Record<string, unknown>)['id'] === 'string'
                  && typeof (item as Record<string, unknown>)['label'] === 'string',
              );
            }
            persistedRules = sink.listPermissionRules();
          } finally {
            sink.close();
          }
        } catch {
          // Fall back to default policy if DB is unreadable
        }
      }
      const gate = new PolicyGate({
        neverRunPatterns: savedNeverRun,
        ruleStore: {
          load: () => persistedRules,
          save: () => {},
          revoke: () => false,
        },
      });
      const mode: PermissionMode = parsed.mode ?? savedMode;
      const tokens = targetExpr.split(/\s+/);
      const knownToolNames = new Set(['read', 'write', 'edit', 'multi_edit', 'exec', 'glob', 'grep', 'fetch', 'web_search', 'repo_map', 'todo', 'artifacts', 'bg_exec', 'delegate', 'delegate_wait']);
      const isToolName = knownToolNames.has(tokens[0]!);
      const toolName = isToolName ? tokens[0]! : 'exec';
      const riskClass: RiskClass = toolName === 'read' || toolName === 'glob' || toolName === 'grep' || toolName === 'repo_map' || toolName === 'todo'
        ? 'read'
        : toolName === 'fetch' || toolName === 'web_search'
          ? 'network'
          : toolName === 'exec' || toolName === 'bg_exec'
            ? 'exec'
            : 'write';
      const dec = await gate.evaluate({
        sessionId: 'doctor-explain',
        workspaceRoot: cwd,
        toolName,
        riskClass,
        summary: targetExpr,
        mode,
        ...(toolName === 'exec' ? { command: isToolName ? tokens.slice(1).join(' ') : targetExpr } : {}),
        ...(!isToolName ? {} : tokens[1] ? { targetPaths: [tokens[1]] } : {}),
      });
      const result = { target: targetExpr, toolName, riskClass, mode, decision: dec.action, decidedBy: dec.decidedBy, reason: dec.reason };
      out(parsed.output === 'json'
        ? `${JSON.stringify(result, null, 2)}\n`
        : `Policy Explain (${mode}):\n  Target:   ${targetExpr}\n  Tool:     ${toolName} (${riskClass})\n  Decision: ${dec.action.toUpperCase()} (${dec.decidedBy})\n  Reason:   ${dec.reason}\n`);
      return 0;
    }

    const report = {
      version: CLI_VERSION,
      runtime: `bun ${Bun.version}`,
      platform: process.platform,
      stateDir: dataDir,
      daemonRunning: Boolean(discovery),
      daemonUrl: discovery?.url ?? null,
      providersCount: BUILTIN_PROVIDERS.length,
      configuredProvidersFromEnv: configuredProviders,
      driversInstalled: {
        native: true,
        'claude-code': Boolean(Bun.which('claude')),
        codex: Boolean(Bun.which('codex')),
        opencode: Boolean(Bun.which('opencode')),
        muse: Boolean(Bun.which('muse')),
        acp: Boolean(Bun.which('acp')),
        antigravity: 'paused (unit-tested locally only pending Google ToS/AUP clarification)',
      },
      sandbox: {
        bwrap: Boolean(Bun.which('bwrap')),
        seatbelt: process.platform === 'darwin' && Boolean(Bun.which('sandbox-exec')),
      },
      ...(subView ? { view: subView } : {}),
    };
    if (parsed.output === 'json') {
      out(`${JSON.stringify(report, null, 2)}\n`);
    } else if (subView === 'routing') {
      out([
        'Driver & Provider Routing:',
        '  Default unmapped providers: GoodVibes Native',
        `  Env-configured providers:   ${configuredProviders.length > 0 ? configuredProviders.join(', ') : '(none in process env; check encrypted store via `goodvibes auth`)'}`,
        `  CLI harnesses installed:    ${Object.entries(report.driversInstalled).filter(([, v]) => v === true).map(([k]) => k).join(', ')}`,
        '  Antigravity (agy):          paused pending Google ToS/AUP clarification',
        '',
      ].join('\n'));
    } else if (subView === 'hooks') {
      const dbPath = join(dataDir, 'goodvibes.db');
      let hookCount = 0;
      if (existsSync(dbPath)) {
        try {
          const sink = new EventSink(dbPath);
          try {
            const rows = sink.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_hooks').get();
            hookCount = rows?.c ?? 0;
          } catch { /* mod_hooks table not enabled yet */ }
          finally { sink.close(); }
        } catch { /* ignore */ }
      }
      out(`Lifecycle Hooks: ${hookCount} registered hook rule(s) in ${dataDir} (stages: pre-turn, post-turn, pre-tool, post-tool). Manage via \`goodvibes hooks\`.\n`);
    } else {
      out([
        `GoodVibes Doctor (${report.version})`,
        `  Runtime:   ${report.runtime} (${report.platform})`,
        `  State dir: ${report.stateDir}`,
        `  Daemon:    ${report.daemonRunning ? `running at ${report.daemonUrl}` : 'not running'}`,
        `  Providers: ${report.providersCount} built-in native providers (${configuredProviders.length} configured in env)`,
        `  Sandbox:   bwrap=${report.sandbox.bwrap}, seatbelt=${report.sandbox.seatbelt}`,
        '',
      ].join('\n'));
    }
    if (parsed.strict && (!report.daemonRunning || (!report.sandbox.bwrap && !report.sandbox.seatbelt))) return 1;
    return 0;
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

  if (parsed.command === 'support-bundle' && (parsed.subArgs[0] === 'inspect' || parsed.subArgs[0] === 'import') && parsed.subArgs[1]) {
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
    const webDistDir = parsed.command === 'web'
      ? resolve(import.meta.dir, '../../web/dist')
      : options.standaloneDaemonOptions?.webDistDir;
    const running = await startDaemon({
      host: parsed.hostname ?? '127.0.0.1',
      port: parsed.port ?? 4878,
      dataDir,
      ...(webDistDir ? { webDistDir } : {}),
      ...options.standaloneDaemonOptions,
    });
    out(`GoodVibes v4 daemon listening on ${running.url}${parsed.hostname && parsed.hostname !== running.host ? ` (bound ${parsed.hostname})` : ''}\n`);
    if (parsed.command === 'web') {
      const webUrl = `${running.url}/?token=${running.token}`;
      out(`WebUI available at ${webUrl}\n`);
      if (parsed.openBrowser) {
        const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
        if (Bun.which(opener)) {
          try { launchDetachedCommand([opener, webUrl], { cwd }); } catch { /* best effort */ }
        }
      }
    }
    await new Promise<void>((resolveStop) => {
      const stop = (): void => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        void running.stop().finally(resolveStop);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    });
    return 0;
  }

  let embeddedDaemon: RunningDaemon | null = null;
  let ephemeralStandaloneDir: string | null = null;
  let client: GoodVibesClient | null = null;
  let overrideSessionToRestore: {
    readonly sessionId: string;
    readonly previous: { readonly permissionMode?: PermissionMode; readonly reasoningEffort?: ReasoningEffort; readonly systemPrompt?: string } | null;
  } | null = null;
  const priorConfigToRestore = new Map<string, { readonly exists: boolean; readonly value: unknown }>();
  const transientRuleIds: string[] = [];

  try {
    let wsUrl: string;
    let token: string;

    if (parsed.standalone) {
      if (!options.standaloneDaemonOptions?.dataDir) {
        ephemeralStandaloneDir = mkdtempSync(join(tmpdir(), 'gv-standalone-'));
      }
      embeddedDaemon = await startDaemon({
        port: 0,
        writeDiscoveryFile: false,
        ...(ephemeralStandaloneDir ? { dataDir: ephemeralStandaloneDir } : {}),
        ...options.standaloneDaemonOptions,
      });
      wsUrl = embeddedDaemon.wsUrl;
      token = embeddedDaemon.token;
    } else {
      const existing = await readLiveDiscovery(dataDir);
      if (existing) {
        wsUrl = existing.wsUrl;
        token = existing.token;
      } else {
        embeddedDaemon = await startDaemon({
          port: 0,
          dataDir,
          writeDiscoveryFile: false,
          ...options.standaloneDaemonOptions,
        });
        wsUrl = embeddedDaemon.wsUrl;
        token = embeddedDaemon.token;
      }
    }

    const activeClient = new GoodVibesClient({ wsUrl, token, reconnect: false });
    client = activeClient;
    await activeClient.connect();
    const snapshot = await activeClient.call<ShellSnapshot>('shell.snapshot', {});

    if (parsed.command === 'status') {
      const summary = {
        connected: true,
        cursor: snapshot.cursor,
        permissionMode: snapshot.permissionMode,
        defaultDriver: snapshot.defaultDriver,
        sessions: snapshot.sessions.length,
        activeFleet: snapshot.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length,
        pendingApprovals: snapshot.approvals.length,
      };
      out(parsed.output === 'json'
        ? `${JSON.stringify(summary, null, 2)}\n`
        : `Daemon: connected (cursor ${summary.cursor}) | Mode: ${summary.permissionMode} | Driver: ${summary.defaultDriver} | Sessions: ${summary.sessions} | Active Fleet: ${summary.activeFleet}\n`);
      return 0;
    }

    if (parsed.command === 'providers') {
      const sub = parsed.subArgs[0];
      if (sub === 'current') {
        const cur = await client.call<{ value: unknown }>('settings.get', { key: 'model.default' }).catch(() => ({ value: null }));
        out(parsed.output === 'json' ? `${JSON.stringify({ defaultModel: cur.value, defaultDriver: snapshot.defaultDriver })}\n` : `Default model: ${String(cur.value ?? '(auto)')} · Default driver: ${snapshot.defaultDriver}\n`);
        return 0;
      }
      if (sub === 'use' && parsed.subArgs[1]) {
        await client.call('settings.set', { key: 'model.default', value: parsed.subArgs[1] });
        out(`Default model set to ${parsed.subArgs[1]}.\n`);
        return 0;
      }
      if (sub === 'discover' && parsed.subArgs[1]) {
        const res = await client.call<{ models: string[] }>('providers.discoverModels', { providerId: parsed.subArgs[1] });
        out(parsed.output === 'json' ? `${JSON.stringify(res, null, 2)}\n` : `${res.models.join('\n')}\n`);
        return 0;
      }
      const res = await client.call<{ providers: Array<{ id: string; displayName: string; configured: boolean; defaultModels: readonly string[] }> }>('providers.list', {});
      if (parsed.output === 'json') { out(`${JSON.stringify(res, null, 2)}\n`); return 0; }
      for (const p of res.providers) {
        out(`[${p.configured ? 'on ' : 'off'}] ${p.id.padEnd(20)} ${p.displayName.padEnd(26)} ${p.defaultModels[0] ?? ''}\n`);
      }
      return 0;
    }

    if (parsed.command === 'drivers') {
      const res = await client.call<{ drivers: Array<{ id: string; displayName: string; installed: boolean; authenticated?: boolean; e2eTestingPaused?: boolean }> }>('drivers.status', {});
      if (parsed.output === 'json') { out(`${JSON.stringify(res, null, 2)}\n`); return 0; }
      for (const d of res.drivers) {
        out(`${d.installed ? '✓' : '·'} ${d.id.padEnd(13)} ${d.displayName}${d.authenticated ? ' [auth]' : ''}${d.e2eTestingPaused ? ' [E2E testing paused]' : ''}\n`);
      }
      return 0;
    }

    if (parsed.command === 'sessions') {
      const sub = parsed.subArgs[0];
      if (sub === 'resume' && parsed.subArgs[1]) {
        const targetId = parsed.subArgs[1];
        const detail = await client.call<{ session?: SessionRecord }>('session.detail', { sessionId: targetId }).catch(() => null);
        if (!detail) {
          return emitUsageError(`Session not found: ${targetId}`, parsed.output, out, errOut);
        }
        if (options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)) {
          parsed = { ...parsed, command: 'tui', resumeSessionId: targetId, prompt: undefined };
        } else {
          out(`Session ${targetId} ready. Resume in an interactive terminal with: goodvibes --resume ${targetId}\n`);
          return 0;
        }
      }
      if (parsed.command === 'sessions') {
        if (sub === 'show' && parsed.subArgs[1]) {
          const detail = await client.call('session.detail', { sessionId: parsed.subArgs[1] });
          out(`${JSON.stringify(detail, null, 2)}\n`);
          return 0;
        }
        if (sub === 'export' && parsed.subArgs[1]) {
          const arg2 = parsed.subArgs[2];
          const isExplicitFormat = arg2 === 'json' || arg2 === 'markdown' || arg2 === 'md';
          const outFile = isExplicitFormat ? parsed.subArgs[3] : arg2;
          const format = isExplicitFormat
            ? (arg2 === 'json' ? 'json' : 'markdown')
            : (outFile?.toLowerCase().endsWith('.json') ? 'json' : 'markdown');
          const res = await client.call<{ content: string }>('session.export', { sessionId: parsed.subArgs[1], format, redactForExport: true });
          if (outFile) {
            const dest = resolve(cwd, outFile);
            writeFileSync(dest, `${res.content}\n`, { encoding: 'utf8', mode: 0o600 });
            try { chmodSync(dest, 0o600); } catch { /* ignore */ }
            out(parsed.output === 'json'
              ? `${JSON.stringify({ ok: true, sessionId: parsed.subArgs[1], format, path: dest })}\n`
              : `Exported session ${parsed.subArgs[1]} (${format}) to ${dest}\n`);
            return 0;
          }
          out(`${res.content}\n`);
          return 0;
        }
        const sessions = snapshot.sessions;
        if (parsed.output === 'json') { out(`${JSON.stringify({ sessions }, null, 2)}\n`); return 0; }
        for (const s of sessions) out(`${s.id}  [${s.driverId}]  ${s.status.padEnd(8)}  ${s.title}\n`);
        return 0;
      }
    }

    if (parsed.command === 'modules') {
      if ((parsed.subArgs[0] === 'enable' || parsed.subArgs[0] === 'disable') && parsed.subArgs[1]) {
        const res = await client.call('modules.setEnabled', {
          moduleId: parsed.subArgs[1],
          enabled: parsed.subArgs[0] === 'enable',
        });
        out(parsed.output === 'json' ? `${JSON.stringify(res)}\n` : `Module "${parsed.subArgs[1]}" ${parsed.subArgs[0]}d.\n`);
        return 0;
      }
      const res = await client.call<{ modules: Array<{ id: string; name: string; enabled: boolean }> }>('modules.list', {});
      if (parsed.output === 'json') { out(`${JSON.stringify(res, null, 2)}\n`); return 0; }
      for (const m of res.modules) out(`[${m.enabled ? 'on ' : 'off'}] ${m.id.padEnd(22)} ${m.name}\n`);
      return 0;
    }

    if (parsed.command === 'mcp') {
      if (parsed.subArgs[0] === 'import') {
        const res = await client.call('mcp.servers.importProjectConfig', { workspaceRoot: cwd });
        out(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (parsed.subArgs[0] === 'remove' && parsed.subArgs[1]) {
        const res = await client.call('mcp.servers.remove', { id: parsed.subArgs[1] });
        out(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      const res = await client.call<{ servers: Array<{ id: string; transport: string; toolCount: number }> }>('mcp.servers.list', {});
      out(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (parsed.command === 'secrets') {
      if (parsed.subArgs[0] === 'set' && parsed.subArgs[1]) {
        const val = parsed.readStdin
          ? (options.stdinText ?? await new Response(Bun.stdin.stream()).text()).trim()
          : parsed.subArgs.slice(2).join(' ');
        if (!val) return emitUsageError('Usage: goodvibes secrets set <KEY> <VALUE> (or --stdin)', parsed.output, out, errOut);
        await client.call('secrets.set', { key: parsed.subArgs[1], value: val });
        out(`Stored encrypted secret "${parsed.subArgs[1]}".\n`);
        return 0;
      }
      if (parsed.subArgs[0] === 'delete' && parsed.subArgs[1]) {
        await client.call('secrets.delete', { key: parsed.subArgs[1] });
        out(`Deleted secret "${parsed.subArgs[1]}".\n`);
        return 0;
      }
      const res = await client.call<{ secrets: Array<{ key: string; scope: string }> }>('secrets.list', {});
      out(parsed.output === 'json'
        ? `${JSON.stringify(res, null, 2)}\n`
        : res.secrets.map((s) => `${s.key} (${s.scope})`).join('\n') + '\n');
      return 0;
    }

    if (parsed.command === 'config') {
      if (parsed.subArgs[0] === 'set' && parsed.subArgs[1] && parsed.subArgs[2] !== undefined) {
        let val: unknown = parsed.subArgs[2];
        try { val = JSON.parse(parsed.subArgs[2]); } catch { /* plain string */ }
        await client.call('settings.set', { key: parsed.subArgs[1], value: val });
        out(`Updated setting "${parsed.subArgs[1]}".\n`);
        return 0;
      }
      if (parsed.subArgs[0] === 'get' && parsed.subArgs[1]) {
        const res = await client.call('settings.get', { key: parsed.subArgs[1] });
        out(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      return emitUsageError('Usage: goodvibes config <get|set> <key> [value]', parsed.output, out, errOut);
    }

    if (parsed.command === 'work') {
      await client.call('modules.setEnabled', { moduleId: 'mod-contracts', enabled: true }).catch(() => {});
      const sub = parsed.subArgs[0] ?? 'list';
      if (sub === 'show' && parsed.subArgs[1]) {
        const res = await client.call('contracts.detail', { contractId: parsed.subArgs[1] });
        out(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (sub === 'create' && parsed.subArgs[1] && parsed.subArgs[2]) {
        const proj = await client.call<{ id: string }>('project.upsert', { name: basename(cwd) || 'workspace', path: cwd });
        const res = await client.call('contracts.create', { projectId: proj.id, title: parsed.subArgs[1], goal: parsed.subArgs.slice(2).join(' ') });
        out(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      const res = await client.call('contracts.list', {});
      out(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (parsed.command === 'remote' && parsed.subArgs[0] === 'discover') {
      const httpBase = wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
      const sshConfigHosts: string[] = [];
      const sshConfigPath = join(homedir(), '.ssh', 'config');
      if (existsSync(sshConfigPath)) {
        try {
          const rawSsh = readFileSync(sshConfigPath, 'utf8');
          for (const line of rawSsh.split(/\r?\n/)) {
            const m = /^\s*Host\s+(.+)$/i.exec(line);
            if (!m) continue;
            const hostPart = m[1]!.replace(/#.*$/, '').trim();
            for (const token of hostPart.split(/\s+/)) {
              if (token && !token.includes('*') && !token.includes('?') && !token.startsWith('!') && !sshConfigHosts.includes(token)) {
                sshConfigHosts.push(token);
              }
            }
          }
        } catch { /* ignore unreadable ~/.ssh/config */ }
      }
      const [devices, tailscale, cluster] = await Promise.all([
        client.call<{ devices: unknown[] }>('remote.listDevices', {}).catch(() => ({ devices: [] })),
        client.call<{ installed?: boolean; online?: boolean; self?: { hostName?: string } }>('tailscale.status', {}).catch(() => null),
        client.call<{ nodes: Array<{ id: string; name: string; status: string }> }>('cluster.listNodes', {}).catch(() => ({ nodes: [] })),
      ]);
      const report = {
        daemonUrl: httpBase,
        wsUrl,
        pairedDevices: devices.devices.length,
        sshConfigHosts,
        tailscale: tailscale ? { installed: Boolean(tailscale.installed), online: Boolean(tailscale.online), host: tailscale.self?.hostName ?? null } : null,
        clusterNodes: cluster.nodes.length,
      };
      out(parsed.output === 'json'
        ? `${JSON.stringify(report, null, 2)}\n`
        : [
            `Daemon URL:   ${httpBase}`,
            `WebSocket:    ${wsUrl}`,
            `Paired:       ${report.pairedDevices} device(s)`,
            `SSH Config:   ${sshConfigHosts.length > 0 ? sshConfigHosts.join(', ') : '(none)'}`,
            `Tailscale:    ${report.tailscale ? (report.tailscale.online ? `online (${report.tailscale.host ?? 'ready'})` : 'offline') : 'module disabled'}`,
            `Cluster:      ${report.clusterNodes} node(s)`,
            '',
          ].join('\n'));
      return 0;
    }

    if (parsed.command === 'pair' || parsed.command === 'remote') {
      await client.call('modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true }).catch(() => {});
      const baseUrl = wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
      const qr = await client.call<{ code: string; url: string; ascii: string; expiresAt: number }>('remote.pairingQr', {
        baseUrl,
        ttlMs: 300_000,
      });
      if (parsed.output === 'json') {
        out(`${JSON.stringify(qr, null, 2)}\n`);
      } else {
        out(`Single-use pairing code: ${qr.code} (expires ${new Date(qr.expiresAt).toISOString()})\nURL: ${qr.url}\n\n${qr.ascii}\n`);
      }
      return 0;
    }

    if (parsed.command === 'support-bundle') {
      await client.call('modules.setEnabled', { moduleId: 'mod-observe', enabled: true }).catch(() => {});
      const res = await client.call<{ bundle: Record<string, unknown> }>('support.bundle', { note: 'Generated by CLI' });
      const outJson = `${JSON.stringify(res.bundle, null, 2)}\n`;
      if (parsed.subArgs[0] === 'export' && parsed.subArgs[1]) {
        const dest = resolve(cwd, parsed.subArgs[1]);
        writeFileSync(dest, outJson, { encoding: 'utf8', mode: 0o600 });
        out(`Exported redacted support bundle to ${dest}\n`);
        return 0;
      }
      out(outJson);
      return 0;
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
      stdinText: options.stdinText,
      isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      output: parsed.output,
      cwd,
      client,
      out,
      errOut,
    });
    if (extCode !== null) return extCode;

    // Apply explicit `-c/--config` overrides (restored in `finally`), NEVER mutating global mode/effort for transient CLI flags
    for (const ov of parsed.configOverrides ?? []) {
      if (!priorConfigToRestore.has(ov.key)) {
        const prev = await client.call<{ exists?: boolean; value: unknown }>('settings.get', { key: ov.key }).catch(() => ({ exists: false, value: null }));
        priorConfigToRestore.set(ov.key, { exists: Boolean(prev.exists), value: prev.value });
      }
      await client.call('settings.set', { key: ov.key, value: ov.value });
    }

    // Handle `goodvibes acp` BEFORE project.upsert(cwd) so GUI IDEs launching from `/` don't fail
    if (parsed.command === 'acp') {
      // Protect ACP JSON-RPC stdout framing by diverting stray console logs to stderr
      const origLog = console.log;
      const origInfo = console.info;
      const origDebug = console.debug;
      console.log = (...a: unknown[]) => console.error(...a);
      console.info = (...a: unknown[]) => console.error(...a);
      console.debug = (...a: unknown[]) => console.error(...a);
      try {
      const acpParty = acpConnectionParty(process.env);
      const activeAcpTurns = new Map<string, { readonly sessionId: string; readonly abort: () => void }>();
      const host = createAcpStdioHost(
        {
          async createSession(sessionCwd, mcpServers) {
            if (mcpServers && mcpServers.length > 0) {
              throw new Error(
                `Per-session ACP MCP servers (${mcpServers.map((s) => s.id).join(', ')}) are not yet supported by the GoodVibes daemon; configure MCP servers via 'goodvibes mcp'.`,
              );
            }
            const p = await client!.call<{ id: string }>('project.upsert', { name: basename(sessionCwd) || 'workspace', path: sessionCwd });
            const s = await client!.call<SessionRecord>('session.create', {
              projectId: p.id,
              title: acpParty.party === 'other' ? `ACP session (${acpParty.who ?? 'external'})` : 'ACP session',
              ...(parsed.driver ? { driverId: parsed.driver } : {}),
              ...(parsed.model ? { model: parsed.model } : {}),
              turnInputParty: acpParty,
              // Non-owner ACP invocations tighten to read-only plan ceiling
              ...(acpParty.party === 'other' ? { permissionMode: 'plan' } : {}),
            });
            return s.id;
          },
          async loadSession(sid) {
            const res = await client!.call<{ session?: SessionRecord }>('session.get', { sessionId: sid }).catch(() => null);
            if (!res?.session) return false;
            if (acpParty.party === 'other') {
              await client!.call('session.tightenCeiling', {
                sessionId: sid,
                permissionMode: 'plan',
                turnInputParty: acpParty,
              });
            }
            return true;
          },
          async cancelSession(sid) {
            await client!.call('turn.cancel', { sessionId: sid }).catch(() => {});
          },
          async closeSession(sid) {
            await client!.call('turn.cancel', { sessionId: sid }).catch(() => {});
          },
          async runPrompt(sid, prompt, onDelta, onToolUpdate, extra) {
            return new Promise((resolveTurn, rejectTurn) => {
              let done = false;
              let cancelRequested = Boolean(extra?.signal?.aborted);
              const cleanup = (): void => {
                if (activeAcpTurns.get(sid)?.sessionId === sid) {
                  activeAcpTurns.delete(sid);
                }
                unsub();
                unsubState();
                extra?.signal?.removeEventListener('abort', onExternalCancel);
              };
              const onExternalCancel = (): void => {
                cancelRequested = true;
                void client!.call('turn.cancel', { sessionId: sid }).catch(() => {});
              };
              extra?.signal?.addEventListener('abort', onExternalCancel, { once: true });
              activeAcpTurns.set(sid, {
                sessionId: sid,
                abort: () => {
                  if (!done) {
                    done = true;
                    cleanup();
                    resolveTurn({ outcome: 'cancelled' });
                  }
                },
              });
              const unsubState = client!.subscribeState((st) => {
                if (!done && st.connection === 'disconnected') {
                  done = true;
                  cleanup();
                  rejectTurn(new Error('Daemon disconnected during ACP prompt'));
                }
              });
              const unsub = client!.subscribeEvents((env) => {
                if (env.sessionId && env.sessionId !== sid) return;
                if (env.event.type === 'turn.delta') {
                  onDelta(env.event.delta);
                } else if (env.event.type === 'turn.thinking_delta') {
                  extra?.onThinkingDelta?.(env.event.delta);
                } else if (env.event.type === 'turn.tool_call') {
                  onToolUpdate?.({
                    callId: env.event.tool.callId,
                    title: env.event.tool.label,
                    kind: env.event.tool.toolName,
                    status: 'in_progress',
                    isStart: true,
                  });
                } else if (env.event.type === 'turn.tool_result') {
                  onToolUpdate?.({
                    callId: env.event.callId,
                    title: env.event.detail ?? env.event.callId,
                    status: env.event.status === 'done' ? 'completed' : 'failed',
                    ...(env.event.error ? { error: env.event.error } : {}),
                  });
                } else if (env.event.type === 'approval.requested') {
                  const appr = env.event.approval;
                  const acpKind =
                    appr.riskClass === 'exec' || appr.riskClass === 'admin'
                      ? 'execute'
                      : appr.riskClass === 'write'
                        ? 'edit'
                        : appr.riskClass === 'network'
                          ? 'fetch'
                          : 'read';
                  const rawInput = appr.detail
                    ? (acpKind === 'execute' ? { command: appr.detail } : { detail: appr.detail })
                    : undefined;
                  void (async () => {
                    const decision = extra?.requestPermission
                      ? await extra.requestPermission({
                          sessionId: sid,
                          toolCallId: appr.callId,
                          title: appr.summary,
                          kind: acpKind,
                          ...(rawInput ? { rawInput } : {}),
                        })
                      : { approved: false, scope: 'once' as const };
                    await client!.call('approval.resolve', {
                      approvalId: appr.id,
                      approved: decision.approved,
                      scope: decision.scope,
                      reason: decision.approved ? 'Approved via ACP client' : 'Denied via ACP client',
                    }).catch(() => {});
                  })();
                } else if (env.event.type === 'turn.completed') {
                  if (!done) { done = true; cleanup(); resolveTurn({ outcome: 'completed' }); }
                } else if (env.event.type === 'turn.cancelled') {
                  if (!done) { done = true; cleanup(); resolveTurn({ outcome: 'cancelled' }); }
                } else if (env.event.type === 'turn.failed') {
                  if (!done) { done = true; cleanup(); resolveTurn({ outcome: 'failed', error: env.event.error }); }
                }
              });
              if (cancelRequested) {
                if (!done) { done = true; cleanup(); resolveTurn({ outcome: 'cancelled' }); }
                return;
              }
              void client!.call('turn.send', { sessionId: sid, content: prompt }).then(() => {
                if (cancelRequested && !done) {
                  void client!.call('turn.cancel', { sessionId: sid }).catch(() => {});
                }
              }).catch((e) => {
                if (!done) { done = true; cleanup(); rejectTurn(e instanceof Error ? e : new Error(String(e))); }
              });
            });
          },
        },
        { writeLine: (line) => out(`${line}\n`) },
      );

      const inflightLines = new Set<Promise<void>>();
      let acpShuttingDown = false;
      await new Promise<void>((resolveAcp) => {
        const rl = createInterface({ input: process.stdin });
        const onSig = (): void => {
          acpShuttingDown = true;
          for (const cur of [...activeAcpTurns.values()]) {
            if (client) {
              void cancelWithGrace(client, cur.sessionId).finally(() => cur.abort());
            } else {
              cur.abort();
            }
          }
          rl.close();
        };
        process.on('SIGINT', onSig);
        process.on('SIGTERM', onSig);
        rl.on('line', (line) => {
          if (acpShuttingDown) return;
          // Dispatch concurrently so `session/cancel` and bidirectional `session/request_permission`
          // responses are processed immediately while `session/prompt` is in flight.
          const p = host.handleLine(line).catch(() => {}).finally(() => {
            inflightLines.delete(p);
          });
          inflightLines.add(p);
        });
        rl.on('close', () => {
          acpShuttingDown = true;
          process.off('SIGINT', onSig);
          process.off('SIGTERM', onSig);
          void host.dispose().catch(() => {}).finally(() => {
            void Promise.allSettled([...inflightLines]).finally(resolveAcp);
          });
        });
      });
      return 0;
      } finally {
        console.log = origLog;
        console.info = origInfo;
        console.debug = origDebug;
      }
    }

    const activeHttpEndpoint = (parsed.standalone || embeddedDaemon !== null)
      ? `http://${parsed.hostname ?? '127.0.0.1'}:${parsed.port ?? 4878}`
      : wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
    const effectiveIntakeBinding = resolvedIntakeBinding ?? buildLocalIntakeBinding(activeHttpEndpoint);

    // Run `--intake-resume` reconciliation BEFORE `session.fork`, `session.setOverrides`, or `permissions.rules.add`
    // so an in-flight driver turn is NEVER stopped or mutated before checking its live status!
    if (parsed.command === 'run' && parsed.intakeResume && resumedIntakeRecord?.sessionId) {
      const detail = await client.call<{
        session?: SessionRecord;
        messages?: Array<{ role: string; content: string }>;
      }>('session.detail', { sessionId: resumedIntakeRecord.sessionId }).catch(() => null);
      if (
        detail?.session
        && (detail.session.status === 'running' || detail.session.status === 'waiting_approval' || Boolean(detail.session.activeTurnId))
      ) {
        const msg = `Original turn is still active on session "${resumedIntakeRecord.sessionId}". Wait for completion or run --intake-cancel.`;
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: false, stopReason: 'native-unknown', sessionId: resumedIntakeRecord.sessionId, error: msg })}\n`);
        } else {
          errOut(`Error: ${msg}\n`);
        }
        return exitCodeForStopReason('native-unknown');
      }
      const msgs = detail?.messages ?? [];
      const matchedUserIdx = [...msgs].reverse().findIndex(
        (m) => m.role === 'user' && m.content.trim() === resumedIntakeRecord!.command.text.trim(),
      );
      if (matchedUserIdx >= 0 && detail?.session) {
        const absUserIdx = msgs.length - 1 - matchedUserIdx;
        const recordedAssistant = msgs.slice(absUserIdx + 1).find((m) => m.role === 'assistant' && m.content.trim().length > 0);
        if (recordedAssistant) {
          try {
            intakeJournal.remove(
              effectiveIntakeBinding,
              resumedIntakeRecord.command.requestId,
              resumedIntakeRecord.command.inputId,
            );
          } catch { /* ignore */ }
          if (parsed.output === 'json') {
            out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: true, stopReason: 'native-recorded', sessionId: resumedIntakeRecord.sessionId, content: recordedAssistant.content })}\n`);
          } else if (parsed.output === 'stream-json') {
            out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, type: 'TURN_RESULT', ok: true, stopReason: 'native-recorded', sessionId: resumedIntakeRecord.sessionId, content: recordedAssistant.content })}\n`);
          } else {
            out(`${recordedAssistant.content}\n`);
          }
          return 0;
        }
      }
    }

    const project = await client.call<{ id: string }>('project.upsert', {
      name: basename(cwd) || 'workspace',
      path: cwd,
    });

    // Resolve or create session (explicit error on --continue when no prior session exists)
    let session: SessionRecord;
    const existingSessions = snapshot.sessions;
    if (parsed.resumeSessionId) {
      const target = existingSessions.find((s) => s.id === parsed.resumeSessionId);
      if (!target) {
        return emitUsageError(`Session not found: ${parsed.resumeSessionId}`, parsed.output, out, errOut);
      }
      session = parsed.forkSession
        ? await client.call<SessionRecord>('session.fork', { sessionId: target.id })
        : target;
    } else if (parsed.continueLast) {
      if (!existingSessions[0]) {
        return emitUsageError('No prior session exists to --continue', parsed.output, out, errOut);
      }
      session = parsed.forkSession
        ? await client.call<SessionRecord>('session.fork', { sessionId: existingSessions[0].id })
        : existingSessions[0];
    } else {
      session = await client.call<SessionRecord>('session.create', {
        projectId: project.id,
        title: resolvedRunPrompt ? resolvedRunPrompt.slice(0, 48) : (parsed.prompt ? parsed.prompt.slice(0, 48) : 'Terminal session'),
        ...(parsed.driver ? { driverId: parsed.driver } : {}),
        ...(parsed.model ? { model: parsed.model } : {}),
      });
    }

    // Apply transient per-session overrides (`--mode`, `--effort`, `--system-prompt`) via owner-only `session.setOverrides`
    // so concurrent WebUI/TUI sessions on the same daemon are NEVER mutated, and snapshot prior overrides for exact restoration!
    let activeModeOverride: PermissionMode | undefined = parsed.mode;
    if (parsed.mode || parsed.effort || parsed.systemPrompt) {
      const ovRes = await client.call<{
        ok: boolean;
        previous?: { permissionMode?: PermissionMode; reasoningEffort?: ReasoningEffort; systemPrompt?: string } | null;
      }>('session.setOverrides', {
        sessionId: session.id,
        ...(parsed.mode ? { permissionMode: parsed.mode } : {}),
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
      );
    }

    // Interactive ANSI TUI loop
    let activeSessionId = session.id;
    if (parsed.resumeSessionId || parsed.continueLast) {
      await activeClient.loadSessionDetail(activeSessionId).catch(() => {});
    }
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
    const mdStream = new StreamingMarkdownRenderer(() => getEffectiveTheme(themeId), undefined, {
      accessible: parsed.accessible,
      inlineImages: !parsed.accessible,
    });
    const persistedHistory = loadCliHistory(dataDir);
    const prevSession = snapshot.sessions.find((s) => s.id !== activeSessionId);
    const liveToolsRes = await activeClient.call<{ tools: unknown[] }>('tools.list', {}).catch(() => null);
    const liveToolCount = Array.isArray(liveToolsRes?.tools) ? liveToolsRes.tools.length : 16;

    // Optional `--ssh [user@]host[:/path]` remote tool transport gated by persisted daemon policy & rules
    let sshClient: SshToolShimClient | undefined;
    if (parsed.sshTarget) {
      const sshTargetParsed = parseSshTarget(parsed.sshTarget);
      const [neverRunSetting, rulesRes] = await Promise.all([
        activeClient.call<{ value: unknown }>('settings.get', { key: 'permissions.neverRun' }).catch(() => ({ value: [] })),
        activeClient.call<{ rules: ReturnType<EventSink['listPermissionRules']> }>('permissions.rules.list', {}).catch(() => ({ rules: [] })),
      ]);
      const loadedNeverRun = Array.isArray(neverRunSetting.value)
        ? neverRunSetting.value.filter(
            (item): item is { id: string; pattern: string; label: string } =>
              Boolean(item)
              && typeof item === 'object'
              && typeof (item as Record<string, unknown>)['id'] === 'string'
              && typeof (item as Record<string, unknown>)['pattern'] === 'string'
              && typeof (item as Record<string, unknown>)['label'] === 'string',
          )
        : [];
      const loadedRules = Array.isArray(rulesRes.rules) ? rulesRes.rules : [];
      const localSshPolicy = new PolicyGate({
        neverRunPatterns: loadedNeverRun,
        ruleStore: { load: () => loadedRules, save: () => {} },
      });
      sshClient = new SshToolShimClient(
        sshTargetParsed,
        async (tool, params) => {
          const risk: RiskClass =
            tool === 'read' || tool === 'find'
              ? 'read'
              : tool === 'write' || tool === 'edit'
                ? 'write'
                : 'exec';
          const cmd = typeof params['command'] === 'string' ? params['command'] : undefined;
          const dec = await localSshPolicy.evaluate({
            sessionId: activeSessionId,
            toolName: `ssh.${tool}`,
            riskClass: risk,
            summary: `SSH remote ${tool} on ${sshTargetParsed.destination}`,
            workspaceRoot: cwd,
            mode: activeModeOverride ?? activeClient.getState().permissionMode,
            ...(cmd ? { command: cmd } : {}),
          });
          if (dec.action === 'allow') return { allowed: true };
          if (dec.action === 'deny') return { allowed: false, reason: dec.reason };
          // `ask` in interactive mode: allow owner-initiated explicit `!cmd` when not never-run/denied,
          // and refuse in strict read-only `plan` mode
          const curMode = activeModeOverride ?? activeClient.getState().permissionMode;
          if (curMode === 'plan' && risk !== 'read') {
            return { allowed: false, reason: 'Blocked in read-only plan mode' };
          }
          return { allowed: true };
        },
        { cwd },
      );
      await sshClient.start();
    }

    const executeSharedInteractiveLine = async (
      line: string,
      hooks: {
        readonly out: (s: string) => void;
        readonly errOut: (s: string) => void;
        readonly getSessionId: () => string;
        readonly buildContext: () => SlashCommandContext;
      },
    ): Promise<void> => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const curSid = hooks.getSessionId();

      const pendingApproval = activeClient.getState().approvals.find((a) => a.sessionId === curSid);
      if (pendingApproval && ['y', 'a', 'w', 'n'].includes(trimmed.toLowerCase())) {
        const key = trimmed.toLowerCase();
        await activeClient.call('approval.resolve', {
          approvalId: pendingApproval.id,
          approved: key !== 'n',
          ...(key === 'a' ? { scope: 'session' } : key === 'w' ? { scope: 'workspace' } : { scope: 'once' }),
        });
        hooks.out(`Resolved approval ${pendingApproval.id} (${key === 'n' ? 'denied' : 'approved'}).\n`);
        return;
      }

      // `!!cmd` runs locally WITHOUT attaching output to model context; `!cmd` attaches `<shell_context>` to next user turn
      if (trimmed.startsWith('!')) {
        const isLocalOnly = trimmed.startsWith('!!');
        const rawCmd = (isLocalOnly ? trimmed.slice(2) : trimmed.replace(/^!(?:shell\s+)?/, '')).trim();
        if (!rawCmd) { hooks.out('Usage: !<shell command> (attach to next prompt) or !!<shell command> (local only)\n'); return; }
        const res = sshClient
          ? await (async () => {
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
        const safeStdout = res.stdout ? redactLocalText(res.stdout) : '';
        const safeStderr = res.stderr ? redactLocalText(res.stderr) : '';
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

      if (trimmed.startsWith('/')) {
        const [cmdName, ...rest] = trimmed.slice(1).split(/\s+/);
        const cmd = cmdName ? slashMap.get(cmdName.toLowerCase()) : undefined;
        if (!cmd) {
          hooks.out(`Unknown command "/${cmdName ?? ''}". Press Ctrl+K (or /menu) for the Command Palette, or /help.\n`);
        } else {
          await cmd.run(rest, hooks.buildContext());
        }
        return;
      }

      const expanded = expandAtFileMentions(trimmed, cwd);
      for (const w of expanded.warnings) hooks.errOut(`${w}\n`);
      if (expanded.attachedFiles.length > 0 && !parsed.quiet) {
        hooks.out(`[attached ${expanded.attachedFiles.map((f) => `@${f}`).join(', ')}]\n`);
      }
      const prefix = pendingShellContext.length > 0 ? `${pendingShellContext.splice(0, pendingShellContext.length).join('\n\n')}\n\n` : '';
      await activeClient.call('turn.send', { sessionId: curSid, content: `${prefix}${expanded.expanded}` });
    };

    const useFullScreenCompositor = (options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY))
      && !parsed.noAltScreen
      && !options.stdout;

    try {
    if (useFullScreenCompositor) {
      await runFullScreenTuiSession({
        client: activeClient,
        cwd,
        dataDir,
        cliVersion: CLI_VERSION,
        initialSession: session,
        initialAgentPaneOpen: agentPaneOpen,
        initialThemeId: themeId,
        initialModeOverride: activeModeOverride,
        noColor: Boolean(parsed.noColor),
        quiet: Boolean(parsed.quiet),
        verbose: Boolean(parsed.verbose),
        toolCount: liveToolCount,
        lastSessionId: prevSession?.id,
        initialHistory: persistedHistory,
        commands,
        slashMap,
        getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, parsed.noColor ? { ...process.env, NO_COLOR: '1' } : process.env, dataDir, probedMode),
        executeLine: async (line, io) => {
          try {
            await executeSharedInteractiveLine(line, {
              out: io.out,
              errOut: io.errOut,
              getSessionId: io.getSessionId,
              buildContext: () => ({
                client: activeClient,
                sessionId: io.getSessionId(),
                projectId: project.id,
                cwd,
                dataDir,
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
                  io.setModeOverride(undefined);
                  pendingShellContext.length = 0;
                  io.setSessionId(id);
                },
                setTheme: (nextTheme) => { themeId = nextTheme; io.setThemeId(nextTheme); },
                onModeChanged: async (nextMode) => {
                  if (io.getModeOverride() !== undefined) {
                    activeModeOverride = nextMode;
                    io.setModeOverride(nextMode);
                    await activeClient.call('session.setOverrides', { sessionId: io.getSessionId(), permissionMode: nextMode }).catch(() => {});
                  }
                },
                pushUndoPrompt: (p) => { undoStack.push(p); },
                popUndoPrompt: () => undoStack.pop(),
                openPalette: io.openPalette,
                openWorkspaceModal: io.openWorkspaceModal,
                clearScreen: io.clearTranscript,
                refreshStatus: () => {},
                exit: () => io.exitTui(),
              }),
            });
          } catch (err) {
            io.errOut(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          }
        },
        ...(parsed.prompt?.trim()
          ? {
              onInitialPrompt: async () => {
                const expanded = expandAtFileMentions(parsed.prompt!.trim(), cwd);
                await activeClient.call('turn.send', { sessionId: activeSessionId, content: expanded.expanded });
              },
            }
          : {}),
      });
      return 0;
    }

    const accessibleOut = parsed.accessible
      ? new InlineViewportRenderer({ write: out, accessible: true })
      : null;
    const writeInline = (chunk: string): void => {
      if (accessibleOut) {
        const lines = chunk.replace(/\r\n?/g, '\n').split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
        accessibleOut.commitLines(lines);
      } else {
        out(chunk);
      }
    };
    const writeInlineErr = (chunk: string): void => {
      if (accessibleOut) {
        errOut(`${sanitizeTerminalPlainText(chunk)}`);
      } else {
        errOut(chunk);
      }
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

    if (!parsed.quiet && !parsed.accessible) {
      const cols = Math.max(40, process.stdout.columns ?? 92);
      const splashLines = renderSplashAnsi(cols, {
        workingDir: cwd,
        model: session.model ?? 'default',
        provider: session.driverId,
        toolCount: liveToolCount,
        lastSessionId: prevSession?.id,
        version: CLI_VERSION,
        noColor: parsed.noColor,
      });
      out(`${splashLines.join('\n')}\n\n`);
    } else if (parsed.accessible && !parsed.quiet) {
      writeInline(`GoodVibes v4 (${CLI_VERSION}) — Accessible screen-reader mode`);
    }
    printStatus();
    if (agentPaneOpen) {
      const f = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {});
      writeInline(renderAgentCockpitPane(true, f.nodes, { approvals: snapshot.approvals, theme: getEffectiveTheme() }));
    }

    const activeTools = new Map<string, { label: string; startedAt: number }>();
    let streamedRawTurn = false;
    let repaintPromptFn: (() => void) | null = null;
    client.subscribeEvents((env) => {
      if (env.sessionId && env.sessionId !== activeSessionId) return;
      const theme = getEffectiveTheme();
      if (env.event.type === 'turn.started') {
        activeTools.clear();
        streamedRawTurn = false;
        mdStream.reset();
      } else if (env.event.type === 'turn.thinking_delta') {
        if (parsed.verbose) writeInline(env.event.delta);
      } else if (env.event.type === 'turn.delta') {
        streamedRawTurn = true;
        const rendered = mdStream.push(env.event.delta);
        if (rendered) writeInline(rendered);
      } else if (env.event.type === 'turn.tool_call') {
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
      } else if (env.event.type === 'approval.requested') {
        writeInline(renderApprovalCard(env.event.approval, theme));
        repaintPromptFn?.();
      } else if (env.event.type === 'queue.enqueued') {
        writeInline(renderQueuedTray(activeClient.getState().queuedBySession[activeSessionId] ?? [], theme));
      } else if (env.event.type === 'turn.usage') {
        if (!parsed.quiet) {
          const u = env.event.usage;
          writeInline(`\n[usage: ${u.inputTokens} in / ${u.outputTokens} out${u.costUsd !== undefined ? ` · $${u.costUsd.toFixed(4)}` : ''}]\n`);
        }
      } else if (env.event.type === 'turn.completed') {
        activeTools.clear();
        if (streamedRawTurn) {
          const tail = mdStream.flush();
          if (tail) writeInline(tail);
          else writeInline('\n');
        } else if (env.event.content) {
          writeInline(`${renderMarkdownAnsi(env.event.content, theme, undefined, { accessible: parsed.accessible, inlineImages: !parsed.accessible })}\n`);
        } else {
          writeInline('\n');
        }
        streamedRawTurn = false;
        mdStream.reset();
        printStatus();
        repaintPromptFn?.();
      } else if (env.event.type === 'turn.cancelled') {
        activeTools.clear();
        streamedRawTurn = false;
        mdStream.reset();
        writeInline('\n[Turn cancelled]\n');
        repaintPromptFn?.();
      } else if (env.event.type === 'turn.failed') {
        activeTools.clear();
        streamedRawTurn = false;
        mdStream.reset();
        writeInlineErr(`\nError: ${env.event.error}\n`);
        repaintPromptFn?.();
      }
    });

    // If a positional prompt was passed to `goodvibes "<prompt>"`, dispatch it right away!
    if (parsed.prompt?.trim()) {
      const expanded = expandAtFileMentions(parsed.prompt.trim(), cwd);
      for (const w of expanded.warnings) writeInlineErr(`${w}\n`);
      await activeClient.call('turn.send', { sessionId: activeSessionId, content: expanded.expanded });
    }

    await new Promise<void>((resolveLoop) => {
      let rlClosed = false;
      let modalActive = false;
      let pendingYoloConfirmUntil = 0;

      const completer = (line: string): [string[], string] => {
        // Dynamic `@file` workspace completion supporting nested subdirectories anywhere in the line
        const atMatch = /(?:^|\s)@([A-Za-z0-9._/-]*)$/.exec(line);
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
            const prefix = line.slice(0, line.length - partial.length);
            return [entries.map((e) => `${prefix}${e}`), line];
          } catch {
            return [[], line];
          }
        }
        if (!line.startsWith('/')) return [[], line];
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx === -1) {
          const coreNames = commands.filter((c) => CORE_SLASH_COMMANDS.has(c.name)).map((c) => `/${c.name}`);
          const allKeys = [...slashMap.keys()].map((k) => `/${k}`);
          const coreHits = coreNames.filter((n) => n.startsWith(line));
          if (coreHits.length > 0) return [coreHits, line];
          const allHits = allKeys.filter((n) => n.startsWith(line));
          return [allHits.length ? allHits : coreNames, line];
        }
        const cmdName = line.slice(1, spaceIdx).toLowerCase();
        const cmd = slashMap.get(cmdName);
        if (!cmd?.complete) return [[], line];
        const afterSpace = line.slice(spaceIdx + 1);
        const partialArgs = afterSpace.split(/\s+/);
        const currentArg = partialArgs[partialArgs.length - 1] ?? '';
        const suggestions = cmd.complete(partialArgs);
        const prefix = line.slice(0, line.length - currentArg.length);
        const hits = suggestions.filter((s) => s.startsWith(currentArg)).map((s) => `${prefix}${s}`);
        return [hits, line];
      };

      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
        prompt: 'gv> ',
        completer,
        history: [...persistedHistory],
        historySize: 500,
      });
      const safePrompt = (): void => { if (!rlClosed && !modalActive) rl.prompt(true); };
      repaintPromptFn = safePrompt;

      const liveHistory: string[] = [...persistedHistory];

      const buildCmdContext = (): SlashCommandContext => ({
        client: activeClient,
        sessionId: activeSessionId,
        projectId: project.id,
        cwd,
        dataDir,
        nextCheckpointNum: () => ++checkpointCounter,
        write: writeInline,
        toggleAgentPane: () => { agentPaneOpen = !agentPaneOpen; return agentPaneOpen; },
        setSessionId: (id) => {
          activeSessionId = id;
          activeModeOverride = undefined;
          pendingShellContext.length = 0;
          streamedRawTurn = false;
          activeTools.clear();
          mdStream.reset();
        },
        setTheme: (nextTheme) => { themeId = nextTheme; },
        onModeChanged: async (nextMode) => {
          if (activeModeOverride !== undefined) {
            activeModeOverride = nextMode;
            await activeClient.call('session.setOverrides', { sessionId: activeSessionId, permissionMode: nextMode }).catch(() => {});
          }
        },
        openPalette: openCommandPaletteModal,
        pushUndoPrompt: (p) => { undoStack.push(p); },
        popUndoPrompt: () => undoStack.pop(),
        refreshStatus: printStatus,
        exit: () => { rlClosed = true; rl.close(); },
      });

      const runWithModalPaused = async <T>(fn: () => Promise<T>): Promise<T> => {
        modalActive = true;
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

      const PARAMETERIZED_COMMANDS = new Set([
        'model', 'driver', 'mode', 'effort', 'switch', 'rename', 'rewind', 'steer', 'queue',
        'search', 'delegate', 'approve', 'deny', 'rollback', 'settings', 'secret', 'login',
      ]);

      const openCommandPaletteModal = async (): Promise<void> => {
        const pickedAction = await runWithModalPaused<{ kind: 'run'; cmd: SlashCommandDef } | { kind: 'prefill'; text: string } | null>(async () => {
          const modalItems: PickerItem[] = [
            { id: '__modal:model', label: 'Switch Model', category: 'Modal', detail: 'Choose from configured provider models' },
            { id: '__modal:driver', label: 'Switch Harness / Driver', category: 'Modal', detail: 'Native, Claude Code, Codex, OpenCode, Muse, ACP' },
            { id: '__modal:mode', label: 'Switch Permission Mode', category: 'Modal', detail: PERMISSION_MODES.join(' · ') },
            { id: '__modal:effort', label: 'Set Reasoning Effort', category: 'Modal', detail: REASONING_EFFORTS.join(' · ') },
            { id: '__modal:sessions', label: 'Switch Session / Branch', category: 'Modal', detail: 'Interactive session & branch picker' },
            { id: '__modal:theme', label: 'Choose Terminal Theme', category: 'Modal', detail: 'Bundled + custom themes' },
            { id: '__modal:modules', label: 'Toggle Opt-In Modules', category: 'Modal', detail: 'Enable or disable platform modules' },
            { id: '__modal:diff', label: 'View Changes / Git Diff', category: 'Modal', detail: 'Inspect working tree diff' },
            { id: '__modal:fleet', label: 'Toggle Fleet & Approvals Cockpit', category: 'Modal', detail: 'Active subagents & pending approvals' },
            ...commands.filter((c) => c.name !== 'menu').map((c) => ({
              id: `cmd:${c.name}`,
              label: `/${c.name}`,
              category: c.category,
              detail: c.summary,
            })),
          ];
          writeInline('\n');
          const picked = await runInteractivePicker({
            title: 'GoodVibes Command Palette & Modals',
            items: modalItems,
            placeholder: 'Type to search actions, modals, modules...',
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: parsed.accessible,
          });
          if (!picked) return null;
          if (picked.id === '__modal:model') {
            const provRes = await activeClient.call<{ providers: Array<{ id: string; displayName: string; configured: boolean; defaultModels: readonly string[] }> }>('providers.list', {});
            const modelItems: PickerItem[] = provRes.providers.flatMap((p) =>
              p.defaultModels.map((m) => ({
                id: m,
                label: m,
                category: p.configured ? `${p.id} ✓` : p.id,
                detail: p.displayName,
              })),
            );
            const mPicked = await runInteractivePicker({
              title: 'Switch Session Model',
              items: modelItems,
              placeholder: 'Filter models (e.g. gpt-5, claude, gemini, ollama)...',
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: parsed.accessible,
            });
            if (mPicked) {
              await activeClient.call('session.update', { sessionId: activeSessionId, model: mPicked.id });
              printStatus();
              writeInline(`Session model set to "${mPicked.id}".\n`);
            }
            return null;
          }
          if (picked.id === '__modal:driver') {
            const dPicked = await runInteractivePicker({
              title: 'Switch Session Harness / Driver',
              items: DRIVER_IDS.filter((id) => id !== 'antigravity').map((id) => ({
                id,
                label: id,
                category: 'Harness',
                detail: id === 'native' ? 'Default GoodVibes Native engine' : `External CLI harness (${id})`,
              })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: parsed.accessible,
            });
            if (dPicked) {
              await activeClient.call('session.update', { sessionId: activeSessionId, driverId: dPicked.id as DriverId });
              printStatus();
              writeInline(`Session driver set to "${dPicked.id}".\n`);
            }
            return null;
          }
          if (picked.id === '__modal:mode') {
            const modePicked = await runInteractivePicker({
              title: 'Switch Permission Mode',
              items: PERMISSION_MODES.map((m) => ({
                id: m,
                label: m,
                category: 'Mode',
                detail: m === 'yolo' ? 'Skips confirmations (never-run still enforced)' : m === 'jev-decides' ? 'System One decision model' : m,
              })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: parsed.accessible,
            });
            if (modePicked) {
              const nextMode = modePicked.id as PermissionMode;
              if (nextMode === 'yolo') {
                const confirmYolo = await runInteractivePicker({
                  title: 'Confirm YOLO Mode (skips confirmations; never-run still enforced)',
                  items: [
                    { id: 'cancel', label: 'Cancel — keep current permission mode', category: 'Safe' },
                    { id: 'confirm', label: 'Enable YOLO mode', category: 'Confirm' },
                  ],
                  theme: getEffectiveTheme(),
                  out: writeInline,
                  accessible: parsed.accessible,
                });
                if (!confirmYolo || confirmYolo.id !== 'confirm') {
                  writeInline('Cancelled YOLO mode switch.\n');
                  return null;
                }
              }
              if (activeModeOverride !== undefined) {
                activeModeOverride = nextMode;
                await activeClient.call('session.setOverrides', { sessionId: activeSessionId, permissionMode: nextMode });
              } else {
                await activeClient.call('permissions.setMode', { mode: nextMode });
              }
              printStatus();
              writeInline(`Permission mode set to "${nextMode}".\n`);
            }
            return null;
          }
          if (picked.id === '__modal:effort') {
            const effPicked = await runInteractivePicker({
              title: 'Set Reasoning Effort',
              items: REASONING_EFFORTS.map((e) => ({ id: e, label: e, category: 'Effort' })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: parsed.accessible,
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
            const sPicked = await runInteractivePicker({
              title: 'Switch Session / Branch',
              items: sessions.map((s) => ({ id: s.id, label: s.title, category: s.driverId, detail: `${s.id} (${s.status})` })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: parsed.accessible,
            });
            if (sPicked) {
              await activeClient.loadSessionDetail(sPicked.id);
              activeSessionId = sPicked.id;
              activeModeOverride = undefined;
              pendingShellContext.length = 0;
              streamedRawTurn = false;
              activeTools.clear();
              mdStream.reset();
              printStatus();
            }
            return null;
          }
          if (picked.id === '__modal:theme') {
            const tPicked = await runInteractivePicker({
              title: 'Choose Terminal Theme',
              items: getAllTuiThemes(dataDir).map((t) => ({ id: t.id, label: t.name, category: 'Theme', detail: t.id })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: parsed.accessible,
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
            const modRes = await activeClient.call<{ modules: Array<{ id: string; name: string; enabled: boolean; builtIn: boolean }> }>('modules.list', {});
            const mPicked = await runInteractivePicker({
              title: 'Toggle Opt-In Module',
              items: modRes.modules.filter((m) => !m.builtIn).map((m) => ({
                id: m.id,
                label: `${m.enabled ? '[on ]' : '[off]'} ${m.name}`,
                category: 'Module',
                detail: m.id,
              })),
              theme: getEffectiveTheme(),
              out: writeInline,
              accessible: parsed.accessible,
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
            if (PARAMETERIZED_COMMANDS.has(cmd.name)) {
              return { kind: 'prefill', text: `/${cmd.name} ` };
            }
            return { kind: 'run', cmd };
          }
          return null;
        });
        if (pickedAction?.kind === 'run') {
          await pickedAction.cmd.run([], buildCmdContext());
          safePrompt();
        } else if (pickedAction?.kind === 'prefill') {
          rl.write(pickedAction.text);
        }
      };

      const openHistorySearchModal = async (): Promise<void> => {
        const picked = await runWithModalPaused(async () => {
          writeInline('\n');
          return runInteractivePicker({
            title: 'Reverse History Search (Ctrl+R)',
            items: liveHistory.slice(0, 100).map((h, i) => ({ id: String(i), label: h, category: 'History' })),
            placeholder: 'Search previous prompts & commands...',
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: parsed.accessible,
          });
        });
        if (picked) {
          // Load into prompt buffer for inspection/editing before pressing Enter
          rl.write(picked.label);
        }
      };

      const resolvingApprovalIds = new Set<string>();
      // Live keypress shortcuts on interactive TTY (instant y/a/w/n approval, Shift+Tab w/ 2-step yolo confirm, Ctrl+K/Ctrl+P palette, Ctrl+R history, Ctrl+O/F2 fleet)
      const onKeypress = (ch: string, key?: { name?: string; shift?: boolean; ctrl?: boolean; meta?: boolean }): void => {
        if (rlClosed || modalActive || !key) return;
        // Instant single-key approval resolution when an approval is pending and the prompt line is empty
        const pendingApproval = activeClient.getState().approvals.find(
          (a) => a.sessionId === activeSessionId && !resolvingApprovalIds.has(a.id),
        );
        const lowered = (ch || '').toLowerCase();
        if (pendingApproval && !key.ctrl && !key.meta && (rl.line === '' || rl.line === ch) && ['y', 'a', 'w', 'n'].includes(lowered)) {
          resolvingApprovalIds.add(pendingApproval.id);
          rl.write(null, { ctrl: true, name: 'u' });
          void activeClient.call('approval.resolve', {
            approvalId: pendingApproval.id,
            approved: lowered !== 'n',
            ...(lowered === 'a' ? { scope: 'session' } : lowered === 'w' ? { scope: 'workspace' } : { scope: 'once' }),
          }).then(() => {
            writeInline(`\nResolved approval ${pendingApproval.id} (${lowered === 'n' ? 'denied' : 'approved'}).\n`);
            safePrompt();
          }).catch((err) => {
            writeInlineErr(`\nApproval error: ${err instanceof Error ? err.message : String(err)}\n`);
            safePrompt();
          }).finally(() => {
            resolvingApprovalIds.delete(pendingApproval.id);
          });
          return;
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
          const curMode = activeModeOverride ?? activeClient.getState().permissionMode;
          const nextIdx = (PERMISSION_MODES.indexOf(curMode) + 1) % PERMISSION_MODES.length;
          const nextMode = PERMISSION_MODES[nextIdx]!;
          if (nextMode === 'yolo' && Date.now() > pendingYoloConfirmUntil) {
            pendingYoloConfirmUntil = Date.now() + 5_000;
            writeInline('\n[Warning] Entering YOLO mode skips confirmations. Press Shift+Tab again within 5s to confirm.\n');
            safePrompt();
            return;
          }
          pendingYoloConfirmUntil = 0;
          const applyMode = activeModeOverride !== undefined
            ? activeClient.call('session.setOverrides', { sessionId: activeSessionId, permissionMode: nextMode }).then(() => { activeModeOverride = nextMode; })
            : activeClient.call('permissions.setMode', { mode: nextMode }).then(() => {});
          void applyMode
            .then(() => {
              writeInline(`\n[Mode cycled to ${nextMode}]\n`);
              printStatus();
              safePrompt();
            })
            .catch((err) => {
              writeInlineErr(`\nMode switch error: ${err instanceof Error ? err.message : String(err)}\n`);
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
      if (process.stdin.isTTY) {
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
        if (modalActive) return;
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

      rl.on('SIGINT', onSigint);
      process.on('SIGINT', onSigint);
      process.on('SIGTERM', onSigterm);
      safePrompt();

      const processTuiLine = async (line: string): Promise<void> => {
        try {
          await executeSharedInteractiveLine(line, {
            out: writeInline,
            errOut: writeInlineErr,
            getSessionId: () => activeSessionId,
            buildContext: buildCmdContext,
          });
        } catch (err) {
          writeInlineErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        safePrompt();
      };

      let lineChain: Promise<void> = Promise.resolve();
      rl.on('line', (line) => {
        lineChain = lineChain.then(() => processTuiLine(line));
      });
      rl.on('close', () => {
        rlClosed = true;
        process.stdin.off('keypress', onKeypress);
        rl.off('SIGINT', onSigint);
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
        try { saveCliHistory(dataDir, liveHistory, slashMap); } catch { /* ignore history write errors */ }
        void lineChain.finally(resolveLoop);
      });
    });
    return 0;
    } finally {
      if (sshClient) {
        try { await sshClient.close(); } catch { /* ignore */ }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
    } else {
      errOut(`Error: ${msg}\n`);
    }
    return 1;
  } finally {
    if (client) {
      for (const ruleId of transientRuleIds) {
        await client.call('permissions.rules.revoke', { id: ruleId }).catch(() => {});
      }
      const configEntries = [...priorConfigToRestore.entries()].reverse();
      for (const [key, prior] of configEntries) {
        if (!prior.exists) {
          await client.call('settings.delete', { key }).catch(() => {});
        } else {
          await client.call('settings.set', { key, value: prior.value }).catch(() => {});
        }
      }
      if (overrideSessionToRestore) {
        if (overrideSessionToRestore.previous) {
          await client.call('session.setOverrides', {
            sessionId: overrideSessionToRestore.sessionId,
            replace: true,
            ...(overrideSessionToRestore.previous.permissionMode ? { permissionMode: overrideSessionToRestore.previous.permissionMode } : {}),
            ...(overrideSessionToRestore.previous.reasoningEffort ? { reasoningEffort: overrideSessionToRestore.previous.reasoningEffort } : {}),
            ...(overrideSessionToRestore.previous.systemPrompt ? { systemPrompt: overrideSessionToRestore.previous.systemPrompt } : {}),
          }).catch(() => {});
        } else {
          await client.call('session.setOverrides', { sessionId: overrideSessionToRestore.sessionId, clear: true }).catch(() => {});
        }
      }
      client.disconnect();
    }
    if (embeddedDaemon) await embeddedDaemon.stop();
    if (ephemeralStandaloneDir) rmSync(ephemeralStandaloneDir, { recursive: true, force: true });
  }
}

async function cancelWithGrace(client: GoodVibesClient, sessionId: string): Promise<void> {
  await Promise.race([
    client.call('turn.cancel', { sessionId }).catch(() => {}),
    new Promise<void>((r) => {
      const t = setTimeout(r, 1_500);
      (t as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
}

async function queueDeleteWithGrace(client: GoodVibesClient, sessionId: string, itemId: string): Promise<void> {
  await Promise.race([
    client.call('queue.delete', { sessionId, itemId }).catch(() => {}),
    new Promise<void>((r) => {
      const t = setTimeout(r, 1_500);
      (t as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
}

async function executeHeadlessRun(
  client: GoodVibesClient,
  sessionId: string,
  parsed: ParsedCliArgs,
  out: (s: string) => void,
  errOut: (s: string) => void,
  stdinOverrideText?: string | undefined,
  parsedSchemaObj?: Record<string, unknown> | undefined,
  intakeMeta?: {
    readonly intakeJournal: NativeConversationIntakeJournal;
    readonly binding: IntakeBinding;
    readonly resumedRecord?: NativeIntakeJournalRecord | undefined;
  } | undefined,
): Promise<number> {
  // Capture durable intake record BEFORE dispatching `turn.send` so crashes/disconnects are recoverable.
  // Surface CAS `conflict` errors cleanly (exit code 3, `native-unknown`) instead of swallowing them!
  let intakeRecord: NativeIntakeJournalRecord | undefined;
  if (intakeMeta) {
    try {
      const now = Date.now();
      const requestId = intakeMeta.resumedRecord?.command.requestId ?? `req_${now}_${Math.random().toString(36).slice(2, 8)}`;
      const inputId = intakeMeta.resumedRecord?.command.inputId ?? `inp_${now}_${Math.random().toString(36).slice(2, 8)}`;
      const expectedRequestId = intakeMeta.resumedRecord ? intakeMeta.resumedRecord.command.requestId : null;
      intakeRecord = intakeMeta.intakeJournal.save(
        intakeMeta.binding,
        {
          command: {
            requestId,
            inputId,
            text: parsed.prompt ?? '',
          },
          sessionId,
          // Keep `captured` state on `--intake-retry` until `turn.send` is accepted by daemon
          state: intakeMeta.resumedRecord?.state ?? 'captured',
          stage: 'routing',
          route: null,
          reason: null,
        },
        expectedRequestId,
      );
    } catch (err) {
      if (err instanceof NativeIntakeJournalError && err.code === 'conflict') {
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: false, stopReason: 'native-unknown', sessionId, error: err.message })}\n`);
        } else {
          errOut(`Error: ${err.message}\n`);
        }
        return exitCodeForStopReason('native-unknown');
      }
      // Read-only filesystem fallback: proceed best-effort only for non-conflict I/O errors
    }
  }

  return new Promise<number>((resolveRun) => {
    let settled = false;
    let cancelling = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sendResolved = false;
    let targetTurnId: string | undefined;
    let queuedMessageId: string | undefined;
    let modelTurnsObserved = 0;
    const activeToolWave = new Set<string>();
    let latestUsage: TurnUsage | undefined;
    let cumulativeCostUsd = 0;
    let emittedTextDelta = false;
    const bufferedEnvelopes: EventEnvelope[] = [];
    let stdinPermRl: ReturnType<typeof createInterface> | null = null;
    let stdinClosed = false;
    const pendingApprovalIds = new Set<string>();
    const preloadedDecisions = new Map<string, { readonly approved: boolean; readonly scope: 'once' | 'session' | 'workspace'; readonly reason?: string | undefined }>();
    const wildcardDecisions: Array<{ readonly approved: boolean; readonly scope: 'once' | 'session' | 'workspace'; readonly reason?: string | undefined }> = [];
    const trackedChildSessions = new Set<string>();
    const runningChildSessions = new Set<string>();
    const childFailures: string[] = [];
    let pendingParentCompletion: { readonly finalContent: string } | null = null;

    // Seed any pre-existing descendant sessions (including multi-level grandchildren on --resume)
    {
      const allSessions = client.getState().sessions;
      let added = true;
      while (added) {
        added = false;
        for (const s of allSessions) {
          if (
            !trackedChildSessions.has(s.id)
            && s.parentSessionId
            && (s.parentSessionId === sessionId || trackedChildSessions.has(s.parentSessionId))
          ) {
            trackedChildSessions.add(s.id);
            if (s.status === 'running' || s.status === 'waiting_approval' || Boolean(s.activeTurnId)) {
              runningChildSessions.add(s.id);
            }
            added = true;
          }
        }
      }
    }

    const cancelRunningChildren = async (): Promise<void> => {
      if (runningChildSessions.size === 0) return;
      const targets = [...runningChildSessions];
      runningChildSessions.clear();
      await Promise.all(targets.map((cid) => cancelWithGrace(client, cid)));
    };

    const finish = (code: number, keepIntakeForRecovery = false): void => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (stdinPermRl) { try { stdinPermRl.close(); } catch { /* ignore */ } stdinPermRl = null; }
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      unsub();
      unsubState();
      if (intakeMeta && !keepIntakeForRecovery && intakeRecord) {
        try {
          intakeMeta.intakeJournal.remove(
            intakeMeta.binding,
            intakeRecord.command.requestId,
            intakeRecord.command.inputId,
          );
        } catch { /* ignore */ }
      }
      resolveRun(code);
    };

    const resolveApprovalNow = (
      approvalId: string,
      approved: boolean,
      scope: 'once' | 'session' | 'workspace',
      reason?: string,
    ): void => {
      pendingApprovalIds.delete(approvalId);
      void client.call('approval.resolve', {
        approvalId,
        approved,
        scope,
        ...(reason ? { reason } : {}),
      }).catch(() => {});
    };

    const handleInteractivePermissionLine = (line: string, deferIfUnknown = false): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as { approvalId?: unknown; approved?: unknown; scope?: unknown; reason?: unknown };
        if (typeof msg.approved === 'boolean') {
          const scope = msg.scope === 'session' || msg.scope === 'workspace' ? msg.scope : 'once';
          const reason = typeof msg.reason === 'string' ? msg.reason : undefined;
          if (msg.approvalId === '*' || msg.approvalId === undefined) {
            const nextPending = pendingApprovalIds.values().next().value as string | undefined;
            if (nextPending) {
              resolveApprovalNow(nextPending, msg.approved, scope, reason);
            } else {
              wildcardDecisions.push({ approved: msg.approved, scope, reason });
            }
            return;
          }
          if (typeof msg.approvalId === 'string') {
            if (deferIfUnknown && !pendingApprovalIds.has(msg.approvalId)) {
              preloadedDecisions.set(msg.approvalId, { approved: msg.approved, scope, reason });
            } else {
              resolveApprovalNow(msg.approvalId, msg.approved, scope, reason);
            }
          }
        }
      } catch { /* ignore malformed stdin line */ }
    };

    // Interactive stdin NDJSON permission responses in stream-json when bare `--answer-permissions` is passed
    if (parsed.answerPermissions === 'stdin' && parsed.output === 'stream-json') {
      if (stdinOverrideText !== undefined) {
        for (const line of stdinOverrideText.split('\n')) {
          handleInteractivePermissionLine(line, true);
        }
        stdinClosed = true;
      } else {
        stdinPermRl = createInterface({ input: process.stdin });
        stdinPermRl.on('line', (line) => handleInteractivePermissionLine(line, false));
        stdinPermRl.on('close', () => {
          stdinClosed = true;
          for (const approvalId of [...pendingApprovalIds]) {
            resolveApprovalNow(approvalId, false, 'once', 'Permission stdin closed before approval response');
          }
        });
      }
    }

    const finishAfterCancellingChildren = (code: number, emit: () => void): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (timer) { clearTimeout(timer); timer = null; }
      unsub();
      unsubState();
      void cancelRunningChildren().finally(() => {
        if (settled) return;
        emit();
        finish(code);
      });
    };

    const cancelAndFinish = (code: number, emit: () => void): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (timer) { clearTimeout(timer); timer = null; }
      unsub();
      unsubState();
      const performCancel = async (): Promise<void> => {
        await cancelRunningChildren();
        if (!sendResolved) {
          const ack = await Promise.race([
            sendPromise.catch(() => null),
            new Promise<null>((r) => {
              const t = setTimeout(() => r(null), 500);
              (t as unknown as { unref?: () => void }).unref?.();
            }),
          ]);
          if (ack?.queued && !ack.turnId) {
            await queueDeleteWithGrace(client, sessionId, ack.messageId);
            return;
          }
          if (ack?.turnId) {
            await cancelWithGrace(client, sessionId);
            return;
          }
          return;
        }
        if (queuedMessageId && !targetTurnId) {
          await queueDeleteWithGrace(client, sessionId, queuedMessageId);
        } else {
          await cancelWithGrace(client, sessionId);
        }
      };
      void performCancel().finally(() => {
        if (settled) return;
        emit();
        finish(code);
      });
    };

    const emitFinalFrame = (payload: Record<string, unknown>): void => {
      if (parsed.output === 'json') {
        out(`${JSON.stringify({ schemaVersion: 1, ...payload, ...(latestUsage ? { usage: latestUsage } : {}) })}\n`);
      } else if (parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: 1, type: 'TURN_RESULT', ...payload, ...(latestUsage ? { usage: latestUsage } : {}) })}\n`);
      }
    };

    const onSignal = (): void => {
      cancelAndFinish(130, () => {
        emitFinalFrame({ ok: false, stopReason: 'cancelled', cancelled: true, sessionId, content: '' });
      });
    };

    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const unsubState = client.subscribeState((st) => {
      if (st.connection === 'disconnected' && !settled && !cancelling) {
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          emitFinalFrame({ ok: false, stopReason: 'disconnected', sessionId, error: 'Daemon connection lost during headless run' });
        } else {
          errOut('Daemon connection lost during headless run.\n');
        }
        finish(3, true);
      }
    });

    if (parsed.timeoutMs && parsed.timeoutMs > 0) {
      timer = setTimeout(() => {
        cancelAndFinish(124, () => {
          if (parsed.output === 'json' || parsed.output === 'stream-json') {
            emitFinalFrame({ ok: false, stopReason: 'timeout', sessionId, error: 'Timed out waiting for turn completion' });
          } else {
            errOut('Timed out waiting for turn completion.\n');
          }
        });
      }, parsed.timeoutMs);
    }

    const extractEventTurnId = (ev: EventEnvelope['event']): string | undefined => {
      if (ev.type === 'approval.requested') return ev.approval.turnId;
      if ('turnId' in ev) return (ev as { turnId?: string }).turnId;
      return undefined;
    };

    const processEnvelope = (env: EventEnvelope): void => {
      if (settled || cancelling) return;
      if (env.sessionId !== sessionId) return;

      if (queuedMessageId && !targetTurnId) {
        if (env.event.type === 'queue.dequeued' && env.event.itemId === queuedMessageId) {
          targetTurnId = env.event.turnId;
        } else if (env.event.type === 'queue.deleted' && env.event.itemId === queuedMessageId) {
          emitFinalFrame({ ok: false, stopReason: 'cancelled', cancelled: true, sessionId, content: '' });
          finish(130);
        }
        return;
      }

      const evTurnId = extractEventTurnId(env.event);
      if (targetTurnId && evTurnId && evTurnId !== targetTurnId) return;

      if (parsed.output === 'stream-json') {
        if (parsed.omitAccumulated && (env.event.type === 'turn.delta' || env.event.type === 'turn.thinking_delta')) {
          const leanEvent: Record<string, unknown> = { ...(env.event as unknown as Record<string, unknown>) };
          delete leanEvent['accumulated'];
          delete leanEvent['content'];
          out(`${JSON.stringify({ schemaVersion: 1, ...env, event: leanEvent })}\n`);
        } else {
          out(`${JSON.stringify({ schemaVersion: 1, ...env })}\n`);
        }
      } else if (parsed.output === 'text' && env.event.type === 'turn.delta') {
        emittedTextDelta = true;
        out(env.event.delta);
      }

      if (env.event.type === 'turn.usage') {
        latestUsage = env.event.usage;
        if (env.event.usage.costUsd !== undefined) {
          // `turn.usage.costUsd` is cumulative for the turn; take max rather than summing repeated step updates
          cumulativeCostUsd = Math.max(cumulativeCostUsd, env.event.usage.costUsd);
          if (parsed.maxBudgetUsd !== undefined && cumulativeCostUsd > parsed.maxBudgetUsd) {
            cancelAndFinish(3, () => {
              if (parsed.output === 'json' || parsed.output === 'stream-json') {
                emitFinalFrame({ ok: false, stopReason: 'budget_exceeded', sessionId, error: `Exceeded --max-budget-usd ($${parsed.maxBudgetUsd})` });
              } else {
                errOut(`Exceeded --max-budget-usd ($${parsed.maxBudgetUsd}).\n`);
              }
            });
            return;
          }
        }
      }

      if (env.event.type === 'turn.tool_call' && env.event.tool.status === 'running') {
        // Only trip --max-turns when a NEW tool wave begins after maxTurns waves already completed,
        // so `--max-turns 1` allows 1 tool wave AND lets the model synthesize its final text answer!
        if (activeToolWave.size === 0 && parsed.maxTurns !== undefined && modelTurnsObserved >= parsed.maxTurns) {
          cancelAndFinish(1, () => {
            if (parsed.output === 'json' || parsed.output === 'stream-json') {
              emitFinalFrame({ ok: false, stopReason: 'max_turns', sessionId, error: `Exceeded --max-turns (${parsed.maxTurns})` });
            } else {
              errOut(`Exceeded --max-turns (${parsed.maxTurns}).\n`);
            }
          });
          return;
        }
        activeToolWave.add(env.event.tool.callId);
      }

      if (env.event.type === 'turn.tool_result') {
        activeToolWave.delete(env.event.callId);
        // Count completed tool-call waves (not individual parallel tool calls)
        if (activeToolWave.size === 0) {
          modelTurnsObserved += 1;
        }
      }

      if (env.event.type === 'approval.resolved') {
        pendingApprovalIds.delete(env.event.approval.id);
      } else if (env.event.type === 'approval.requested') {
        // In interactive stdin mode under stream-json, use preloaded/live stdin NDJSON responses or fail-closed on EOF
        if (parsed.answerPermissions === 'stdin' && parsed.output === 'stream-json') {
          const approvalId = env.event.approval.id;
          const exact = preloadedDecisions.get(approvalId);
          if (exact) {
            preloadedDecisions.delete(approvalId);
            resolveApprovalNow(approvalId, exact.approved, exact.scope, exact.reason);
            return;
          }
          const wildcard = wildcardDecisions.shift();
          if (wildcard) {
            resolveApprovalNow(approvalId, wildcard.approved, wildcard.scope, wildcard.reason);
            return;
          }
          if (stdinClosed) {
            resolveApprovalNow(approvalId, false, 'once', 'Permission stdin closed before approval response');
            return;
          }
          pendingApprovalIds.add(approvalId);
          return;
        }
        const allow = parsed.answerPermissions === 'allow';
        void client.call('approval.resolve', {
          approvalId: env.event.approval.id,
          approved: allow,
          scope: 'once',
          reason: allow
            ? 'Allowed via --answer-permissions=allow'
            : 'Headless run requires explicit permission mode or --answer-permissions=allow',
        }).catch(() => {});
      } else if (env.event.type === 'turn.completed') {
        const finalContent = env.event.content ?? '';
        const failEarly = (stopReason: string, msg: string, content?: string): void => {
          finishAfterCancellingChildren(1, () => {
            if (parsed.output === 'json' || parsed.output === 'stream-json') {
              emitFinalFrame({ ok: false, stopReason, sessionId, ...(content !== undefined ? { content } : {}), error: msg });
            } else {
              errOut(`Error: ${msg}.\n`);
            }
          });
        };
        if (!finalContent.trim()) {
          failEarly('empty_response', 'Model returned an empty response');
          return;
        }
        if (parsedSchemaObj) {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(finalContent.trim());
          } catch {
            failEarly('schema_error', 'Model output is not valid JSON matching --schema', finalContent);
            return;
          }
          const expectedType = typeof parsedSchemaObj['type'] === 'string' ? parsedSchemaObj['type'] : undefined;
          const matchesSchemaType = (val: unknown, t: string): boolean => {
            if (t === 'object') return Boolean(val && typeof val === 'object' && !Array.isArray(val));
            if (t === 'array') return Array.isArray(val);
            if (t === 'string') return typeof val === 'string';
            if (t === 'boolean') return typeof val === 'boolean';
            if (t === 'null') return val === null;
            if (t === 'number') return typeof val === 'number' && Number.isFinite(val);
            if (t === 'integer') return typeof val === 'number' && Number.isInteger(val);
            return true;
          };
          if (expectedType && !matchesSchemaType(parsedJson, expectedType)) {
            failEarly('schema_error', `Model output does not match --schema type "${expectedType}"`, finalContent);
            return;
          }
          if (Array.isArray(parsedSchemaObj['required']) && parsedSchemaObj['required'].length > 0) {
            if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
              failEarly('schema_error', 'Model output must be a JSON object to satisfy --schema required fields', finalContent);
              return;
            }
            const rec = parsedJson as Record<string, unknown>;
            const missing = parsedSchemaObj['required'].filter((k): k is string => typeof k === 'string' && !Object.hasOwn(rec, k));
            if (missing.length > 0) {
              failEarly('schema_error', `Missing required --schema fields: ${missing.join(', ')}`, finalContent);
              return;
            }
          }
        }
        const settleParentCompletion = (content: string): void => {
          if (childFailures.length > 0) {
            const childErr = `Delegated child session(s) failed: ${childFailures.join('; ')}`;
            if (parsed.output === 'json' || parsed.output === 'stream-json') {
              emitFinalFrame({ ok: false, stopReason: 'error', sessionId, content, error: childErr });
            } else {
              if (!emittedTextDelta && content) out(`${content}\n`);
              errOut(`Error: ${childErr}\n`);
            }
            finish(1);
            return;
          }
          if (parsed.output === 'json' || parsed.output === 'stream-json') {
            emitFinalFrame({ ok: true, stopReason: 'completed', sessionId, content });
          } else if (parsed.output === 'text') {
            if (!emittedTextDelta && content) {
              out(content);
            }
            out('\n');
          }
          finish(0);
        };
        if (runningChildSessions.size > 0) {
          pendingParentCompletion = { finalContent };
          return;
        }
        settleParentCompletion(finalContent);
      } else if (env.event.type === 'turn.cancelled') {
        const partialContent = env.event.partialContent;
        finishAfterCancellingChildren(130, () => {
          emitFinalFrame({ ok: false, stopReason: 'cancelled', cancelled: true, sessionId, content: partialContent });
        });
      } else if (env.event.type === 'turn.failed') {
        const turnError = env.event.error;
        finishAfterCancellingChildren(1, () => {
          if (parsed.output === 'json' || parsed.output === 'stream-json') {
            emitFinalFrame({ ok: false, stopReason: 'error', sessionId, error: turnError });
          } else {
            errOut(`Error: ${turnError}\n`);
          }
        });
      }
    };

    const handleChildApprovalEvent = (env: EventEnvelope): void => {
      if (env.event.type === 'approval.resolved') {
        pendingApprovalIds.delete(env.event.approval.id);
        return;
      }
      if (env.event.type !== 'approval.requested') return;
      if (parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: 1, ...env })}\n`);
      }
      if (parsed.answerPermissions === 'stdin' && parsed.output === 'stream-json') {
        const approvalId = env.event.approval.id;
        const exact = preloadedDecisions.get(approvalId);
        if (exact) {
          preloadedDecisions.delete(approvalId);
          resolveApprovalNow(approvalId, exact.approved, exact.scope, exact.reason);
          return;
        }
        const wildcard = wildcardDecisions.shift();
        if (wildcard) {
          resolveApprovalNow(approvalId, wildcard.approved, wildcard.scope, wildcard.reason);
          return;
        }
        if (stdinClosed) {
          resolveApprovalNow(approvalId, false, 'once', 'Permission stdin closed before approval response');
          return;
        }
        pendingApprovalIds.add(approvalId);
        return;
      }
      const allow = parsed.answerPermissions === 'allow';
      void client.call('approval.resolve', {
        approvalId: env.event.approval.id,
        approved: allow,
        scope: 'once',
        reason: allow
          ? 'Allowed via --answer-permissions=allow'
          : 'Headless run requires explicit permission mode or --answer-permissions=allow',
      }).catch(() => {});
    };

    const maybeFinishAfterChildSettled = (): void => {
      if (!pendingParentCompletion || runningChildSessions.size > 0 || settled || cancelling) return;
      const content = pendingParentCompletion.finalContent;
      pendingParentCompletion = null;
      if (childFailures.length > 0) {
        const childErr = `Delegated child session(s) failed: ${childFailures.join('; ')}`;
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          emitFinalFrame({ ok: false, stopReason: 'error', sessionId, content, error: childErr });
        } else {
          if (!emittedTextDelta && content) out(`${content}\n`);
          errOut(`Error: ${childErr}\n`);
        }
        finish(1);
        return;
      }
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        emitFinalFrame({ ok: true, stopReason: 'completed', sessionId, content });
      } else if (parsed.output === 'text') {
        if (!emittedTextDelta && content) {
          out(content);
        }
        out('\n');
      }
      finish(0);
    };

    const unsub = client.subscribeEvents((env: EventEnvelope) => {
      if (settled || cancelling) return;
      if (
        env.event.type === 'session.created'
        && env.event.session.parentSessionId
        && (env.event.session.parentSessionId === sessionId || trackedChildSessions.has(env.event.session.parentSessionId))
      ) {
        trackedChildSessions.add(env.event.session.id);
        return;
      }
      if (env.sessionId && trackedChildSessions.has(env.sessionId)) {
        if (env.event.type === 'approval.requested' || env.event.type === 'approval.resolved') {
          handleChildApprovalEvent(env);
        } else if (env.event.type === 'turn.started') {
          runningChildSessions.add(env.sessionId);
        } else if (env.event.type === 'turn.completed') {
          runningChildSessions.delete(env.sessionId);
          maybeFinishAfterChildSettled();
        } else if (env.event.type === 'turn.cancelled') {
          runningChildSessions.delete(env.sessionId);
          childFailures.push(`${env.sessionId}: cancelled`);
          maybeFinishAfterChildSettled();
        } else if (env.event.type === 'turn.failed') {
          runningChildSessions.delete(env.sessionId);
          childFailures.push(`${env.sessionId}: ${env.event.error}`);
          maybeFinishAfterChildSettled();
        }
        return;
      }
      if (env.sessionId !== sessionId) return;
      if (!sendResolved) {
        bufferedEnvelopes.push(env);
        return;
      }
      processEnvelope(env);
    });

    const sendPromise = client.call<{ queued: boolean; messageId: string; turnId?: string }>('turn.send', {
      sessionId,
      content: parsed.prompt!,
    });

    void sendPromise
      .then((res) => {
        if (settled || cancelling) return;
        if (res.turnId) targetTurnId = res.turnId;
        else if (res.queued) queuedMessageId = res.messageId;
        if (intakeMeta && intakeRecord) {
          try {
            intakeRecord = intakeMeta.intakeJournal.save(
              intakeMeta.binding,
              {
                command: intakeRecord.command,
                sessionId,
                ...(res.turnId ? { turnId: res.turnId } : {}),
                state: res.turnId ? 'turn' : 'processing',
                stage: 'deciding',
                route: 'converse',
                reason: null,
                ...(res.turnId ? { execution: { sourceRevision: 1, target: res.turnId } } : {}),
              },
              intakeRecord.command.requestId,
            );
          } catch { /* ignore journal update errors */ }
        }
        sendResolved = true;
        for (const env of bufferedEnvelopes) {
          if (settled || cancelling) break;
          processEnvelope(env);
        }
        bufferedEnvelopes.length = 0;
      })
      .catch((e: unknown) => {
        if (settled || cancelling) return;
        const msg = e instanceof Error ? e.message : String(e);
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          emitFinalFrame({ ok: false, stopReason: 'error', sessionId, error: msg });
        } else {
          errOut(`${msg}\n`);
        }
        // Preserve `captured` intake record when `turn.send` fails before server acceptance so `--intake-retry` recovers it!
        finish(1, true);
      });
  });
}
