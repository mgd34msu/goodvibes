/**
 * Shared interactive startup, hook, plugin-UI, SSH, theme-watcher, wake-setup,
 * spending-alert, and mode/question-card wiring for `goodvibes` (TUI) and
 * `goodvibes-agent` (Agent).
 */

import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import type { NoticeLevel } from '@goodvibes/engine/platform/platform/core';
import {
  combinePreInputHookText,
  firePreInputHook,
  type HookDispatcher,
  type HookWorkbench,
} from '@goodvibes/engine/platform/platform/hooks';
import type { PluginManager } from '@goodvibes/engine/platform/platform/plugins';
import { emitAgentAwaitingMessage, emitAgentAwaitingTool } from '@goodvibes/engine/platform/platform/runtime/emitters';
import type { VoiceSetupService } from '@goodvibes/engine/platform/platform/runtime/voice-setup';
import type { ToolRegistry } from '@goodvibes/engine/platform/platform/tools';
import type { SshRemoteTarget } from '@goodvibes/engine/platform/platform/runtime/remote';
import { getInteractiveTerminalLaunchError } from './startup-lifecycle.js';
import {
  createBugDiagnosticsCollector,
  createRuntimeReloader,
  initCustomThemesWithWatcher,
  type InlineFrameController,
} from './interactive-surface-helpers.js';
import {
  attachInteractiveSshTools,
  createInlineImageEmitter,
  wireRemoteMcpSpawner,
  type InlineImageConversationSource,
  type InteractiveSshAttachHandle,
  type RemoteStdioMcpRegistryTarget,
} from './interactive-session-helpers.js';
import { createPluginPanelsModal, type TerminalPluginUIHost } from './plugin-ui-host.js';
import { createModeWordsSource, getSharedModeFlash, type ModeWordsSource } from './session-permission-mode.js';
import { terminalAskFacts, type TerminalAskContext } from './permission-prompt-facts.js';
import { OwnerQuestionCard, ownerQuestionInbox, type QuestionCardDeps } from './question-card.js';
import { proposesSpeechToText, type WakeSetupPlanRunner } from './wake-setup-plan.js';
import { spendingAlertWatch, type UsageTracker } from './places/conversation-spending.js';
import type { SurfaceModalHost } from './surface-modal-host.js';
import type { ConcealedInputRequest } from './concealed-input.js';
import type { PlainLineInputRequest } from './plain-line-input.js';
import type { OpenSelection } from './selection-modal.js';
import type { ReloadSummary } from './reload-command.js';
import type { BugBundleDiagnosticPayload } from './bug-command.js';

/**
 * Refuse interactive launch when stdin/stdout are not a TTY (pipe, script, `< /dev/null`)
 * before touching terminal raw mode. Writes one honest fatal line and exits 2.
 */
export function assertInteractiveTerminalOrExit(options: {
  readonly binary: string;
  readonly stdinIsTTY: boolean | undefined;
  readonly stdoutIsTTY: boolean | undefined;
  readonly promptFlag?: string | undefined;
  readonly rawCommand?: string | undefined;
  readonly positionals: readonly string[];
  readonly writeFatalLine: (line: string) => void;
  readonly exit?: ((code: number) => never) | undefined;
}): void {
  const terminalLaunchError = getInteractiveTerminalLaunchError({
    binary: options.binary,
    stdinIsTTY: options.stdinIsTTY,
    stdoutIsTTY: options.stdoutIsTTY,
    words: options.promptFlag ?? (options.rawCommand === undefined && options.positionals.length > 0 ? options.positionals.join(' ') : undefined),
  });
  if (terminalLaunchError !== null) {
    options.writeFatalLine(terminalLaunchError);
    (options.exit ?? ((code: number) => process.exit(code)))(2);
  }
}

/**
 * Re-surface pre-alt-screen launch self-update lines inside the session:
 * finished/failed notices go high; in-progress download lines stay low.
 */
export function announceLaunchUpdateLines(
  lines: readonly string[],
  router: { low(message: string): unknown; high(message: string, level?: NoticeLevel): unknown },
): void {
  for (const line of lines) {
    if (line.startsWith('downloading ')) router.low(`[Update] ${line}`);
    else router.high(`[Update] ${line}`);
  }
}

/**
 * Turning wake-word detection on from anywhere (settings, `/settings`, a model's
 * settings call) runs the surface's wake setup plan and shows its outcome.
 */
export function subscribeWakeWordSetup(options: {
  readonly configManager: Pick<ConfigManager, 'subscribe'>;
  readonly voiceSetup: Pick<VoiceSetupService, 'setup'>;
  readonly runner: Pick<WakeSetupPlanRunner, 'runWakeSetupPlan' | 'wakeSetupRunning'>;
  readonly router: {
    userAction(message: string): unknown;
    high(message: string, level?: NoticeLevel): unknown;
  };
  readonly render: () => void;
}): () => void {
  return options.configManager.subscribe('voice.wake.enabled', (enabled) => {
    if (enabled !== true || options.runner.wakeSetupRunning()) return;
    void options.runner.runWakeSetupPlan(options.voiceSetup).then(
      (outcome) => {
        options.router.userAction(
          [
            'Wake-Word Setup',
            outcome.rendered,
            ...(proposesSpeechToText(outcome)
              ? ['(Set up the wake word with "Install it too" in the System place, Voice, to install it now.)']
              : []),
          ].join('\n'),
        );
        options.render();
      },
      (error: unknown) => {
        options.router.high(`Wake-Word Setup: ${error instanceof Error ? error.message : String(error)}`, 'error');
        options.render();
      },
    );
  });
}

/**
 * Check the daemon's spending alert after each completed turn and emit a
 * one-shot warning receipt in the conversation when the threshold is crossed.
 */
export function subscribeSpendingAlert(options: {
  readonly tracker: UsageTracker;
  readonly onTurnCompleted: (listener: () => void) => () => void;
  readonly userReceipt: (message: string, level: NoticeLevel) => unknown;
  readonly render: () => void;
}): () => void {
  const spendingAlert = spendingAlertWatch(options.tracker);
  return options.onTurnCompleted(() => {
    const said = spendingAlert();
    if (said) {
      options.userReceipt(said, 'warning');
      options.render();
    }
  });
}

export type PreInputHookEvaluation =
  | { readonly allowed: true; readonly text: string }
  | { readonly allowed: false; readonly reason: string; readonly emptyRewrite: boolean };

/**
 * Run `Pre:input:submit` hooks for an interactive surface and combine any
 * rewritten text + `additionalContext`. Reports blocked/empty outcomes via `notify`.
 */
export async function evaluatePreInputSubmitHook(options: {
  readonly hookDispatcher: HookDispatcher | undefined;
  readonly sessionId: string;
  readonly text: string;
  readonly surface: 'tui' | 'agent';
  readonly delivery: 'turn' | 'steer' | 'follow-up';
  readonly spokenOutput?: boolean | undefined;
  readonly notify?: ((message: string, level?: NoticeLevel) => void) | undefined;
  readonly notifyOnEmpty?: boolean | undefined;
  readonly render?: (() => void) | undefined;
}): Promise<PreInputHookEvaluation> {
  const outcome = await firePreInputHook(options.hookDispatcher, options.sessionId, {
    text: options.text,
    surface: options.surface,
    delivery: options.delivery,
    ...(options.spokenOutput !== undefined ? { spokenOutput: options.spokenOutput } : {}),
  });
  if (!outcome.allowed) {
    const reason = outcome.reason ?? 'denied';
    options.notify?.(`[Input] Blocked by Pre:input:submit hook: ${reason}`, 'warning');
    options.render?.();
    return { allowed: false, reason, emptyRewrite: false };
  }
  const finalText = combinePreInputHookText(outcome.text, outcome.additionalContext);
  if (!finalText.trim()) {
    const reason = 'Pre:input:submit hook rewrote input to empty.';
    if (options.notifyOnEmpty !== false) {
      options.notify?.(`[Input] Skipped: ${reason}`, 'warning');
    }
    options.render?.();
    return { allowed: false, reason, emptyRewrite: true };
  }
  return { allowed: true, text: finalText };
}

/**
 * Wrap a delegated background agent's permission ask so the runtime bus marks
 * the agent as waiting on the owner while the card is open and waiting on its
 * tool call once answered.
 */
export function wrapDelegatedAgentAskCallback<Decision>(options: {
  readonly bus: Parameters<typeof emitAgentAwaitingMessage>[0];
  readonly sessionId: string;
  readonly request: {
    readonly callId: string;
    readonly tool: string;
    readonly attribution?: { readonly kind: string; readonly agentId?: string | undefined } | undefined;
  };
  readonly resolve: (decision: Decision) => void;
}): (decision: Decision) => void {
  const askingAgent = options.request.attribution?.kind === 'background-agent'
    ? (options.request.attribution.agentId ?? null)
    : null;
  if (askingAgent === null) return options.resolve;
  const emitter = {
    sessionId: options.sessionId,
    traceId: `${options.sessionId}:ask:${options.request.callId}`,
    source: 'permission-card',
  };
  emitAgentAwaitingMessage(options.bus, emitter, { agentId: askingAgent });
  return (decision: Decision) => {
    emitAgentAwaitingTool(options.bus, emitter, {
      agentId: askingAgent,
      callId: options.request.callId,
      tool: options.request.tool,
    });
    options.resolve(decision);
  };
}

/**
 * Wire the shared permission-mode words source, mode flash repaint hook,
 * ask context factory, and `OwnerQuestionCard` pinned above the composer.
 */
export function wireInteractiveModeAndQuestionCard(options: {
  readonly program: 'tui' | 'agent';
  readonly configManager: ConfigManager;
  readonly shellPaths: Parameters<typeof ownerQuestionInbox>[0];
  readonly workingDirectory: string;
  readonly homeDirectory: string;
  readonly getSessionId: () => string;
  readonly keys: QuestionCardDeps['keys'];
  readonly render: () => void;
  readonly notify: (message: string) => void;
}): {
  readonly modeWords: ModeWordsSource;
  readonly askContext: () => TerminalAskContext;
  readonly ownerQuestionCard: OwnerQuestionCard;
  readonly unsubs: readonly (() => void)[];
} {
  const modeWords = createModeWordsSource(options.configManager, () => options.render(), getSharedModeFlash());
  getSharedModeFlash().onChange = () => options.render();
  const askContext = (): TerminalAskContext => ({
    workingDirectory: options.workingDirectory,
    homeDirectory: options.homeDirectory,
    modeInForce: modeWords.current(),
    currentSessionId: options.getSessionId(),
  });
  const ownerQuestionCard = new OwnerQuestionCard({
    inbox: ownerQuestionInbox(options.shellPaths, options.program),
    sessionId: options.getSessionId,
    facts: () => terminalAskFacts(askContext()),
    render: () => options.render(),
    notify: (message) => {
      options.notify(message);
      options.render();
    },
    keys: options.keys,
  });
  const stopQuestionCard = ownerQuestionCard.start();
  return {
    modeWords,
    askContext,
    ownerQuestionCard,
    unsubs: [() => modeWords.stop(), stopQuestionCard],
  };
}

/**
 * Wire custom JSON theme loading + debounced `fs.watch` hot-reload, applying
 * the active theme name, clearing cached transcript lines, and requesting a render.
 */
export function wireCustomThemeHotReload(options: {
  readonly homeDirectory: string;
  readonly workingDirectory: string;
  readonly configManager: Pick<ConfigManager, 'get'>;
  readonly setActiveThemeName: (name: string) => unknown;
  readonly invalidateTranscript: () => void;
  readonly render: () => void;
}): () => void {
  return initCustomThemesWithWatcher({
    homeDirectory: options.homeDirectory,
    workingDirectory: options.workingDirectory,
    onReload: () => {
      options.setActiveThemeName(String(options.configManager.get('display.theme') ?? ''));
      options.invalidateTranscript();
      options.render();
    },
  });
}

export interface InteractivePluginAndReloadCommandContext {
  openSelection?: OpenSelection | undefined;
  beginConcealedInput?: ((req: ConcealedInputRequest) => void) | undefined;
  beginPlainInput?: ((req: PlainLineInputRequest) => void) | undefined;
  setComposerText?: ((text: string) => void) | undefined;
  reloadRuntime?: (() => Promise<ReloadSummary>) | undefined;
  collectBugDiagnostics?: ((note?: string) => BugBundleDiagnosticPayload | Promise<BugBundleDiagnosticPayload>) | undefined;
  listPluginPanels?: (() => ReturnType<TerminalPluginUIHost['listPanels']>) | undefined;
  openPluginPanels?: ((panelId?: string) => boolean) | undefined;
}

export interface InteractivePluginAndReloadInput {
  prompt: string;
  cursorPos: number;
  readonly surfaceModals: SurfaceModalHost;
  beginConcealedInput(req: ConcealedInputRequest): void;
  beginPlainInput(req: PlainLineInputRequest): void;
}

/**
 * Wire shared interactive command-context hooks (line prompts, composer text,
 * `/reload`, `/bug`, plugin UI host + panels modal, fail-closed `--ssh` tool
 * shim attachment, and the inline image emitter).
 */
export async function wireInteractivePluginAndReloadContext(options: {
  readonly product: 'goodvibes' | 'goodvibes-agent';
  readonly version: string;
  readonly surfaceRoot: string;
  readonly homeDirectory: string;
  readonly workingDirectory: string;
  readonly configManager: Pick<ConfigManager, 'get'>;
  readonly commandContext: InteractivePluginAndReloadCommandContext;
  readonly getInput: () => InteractivePluginAndReloadInput;
  readonly getRuntime: () => { readonly sessionId: string; readonly model: string; readonly provider: string };
  readonly conversation: InlineImageConversationSource & {
    getMessageSnapshot(): readonly { readonly role: string; readonly content: unknown }[];
  };
  readonly pluginUiHost: TerminalPluginUIHost;
  readonly pluginManager?: Pick<PluginManager, 'reload'> | undefined;
  readonly hookWorkbench?: Pick<HookWorkbench, 'loadAndApplyManagedHooks' | 'getHooksFilePath'> | undefined;
  readonly hookDispatcher?: Pick<HookDispatcher, 'listHooks' | 'clearLoaded'> | undefined;
  readonly setActiveThemeName: (name: string) => unknown;
  readonly invalidateTranscript: () => void;
  readonly sshSpec?: string | undefined;
  readonly mcpRegistry?: RemoteStdioMcpRegistryTarget | undefined;
  readonly toolRegistry: ToolRegistry;
  readonly checkPermission: (
    tool: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly afterSshOverride?: ((target: SshRemoteTarget, overridden: readonly string[]) => void) | undefined;
  readonly onCleanup: (cleanup: () => void) => void;
  readonly notify: (message: string, level?: NoticeLevel) => void;
  readonly accessible: boolean;
  readonly inlineFrameController: Pick<InlineFrameController, 'clearInline'> | null;
  readonly stdout: { write(chunk: string): boolean };
  readonly render: () => void;
}): Promise<{
  readonly emitPendingInlineImages: (inInlineMode: boolean) => void;
  readonly sshAttachment?: InteractiveSshAttachHandle | undefined;
}> {
  const { commandContext, pluginUiHost, render } = options;

  commandContext.beginConcealedInput = (req) => options.getInput().beginConcealedInput(req);
  commandContext.beginPlainInput = (req) => options.getInput().beginPlainInput(req);
  commandContext.setComposerText = (text) => {
    const input = options.getInput();
    input.prompt = text;
    input.cursorPos = text.length;
    render();
  };
  commandContext.reloadRuntime = createRuntimeReloader({
    homeDirectory: options.homeDirectory,
    workingDirectory: options.workingDirectory,
    surfaceRoot: options.surfaceRoot,
    getHooksFilePath: () => (options.configManager.get('tools.hooksFile') as string | undefined) || undefined,
    pluginManager: options.pluginManager,
    hookWorkbench: options.hookWorkbench,
    hookDispatcher: options.hookDispatcher,
    onThemesReloaded: () => {
      options.setActiveThemeName(String(options.configManager.get('display.theme') ?? ''));
      options.invalidateTranscript();
      render();
    },
  });
  commandContext.collectBugDiagnostics = createBugDiagnosticsCollector({
    version: options.version,
    product: options.product,
    workingDirectory: options.workingDirectory,
    getRuntime: options.getRuntime,
    getRecentMessages: () => options.conversation.getMessageSnapshot(),
  });
  pluginUiHost.bindInteractive({
    openSelection: () => commandContext.openSelection,
    beginPlainInput: () => commandContext.beginPlainInput,
    beginConcealedInput: () => commandContext.beginConcealedInput,
  });
  commandContext.listPluginPanels = () => pluginUiHost.listPanels();
  commandContext.openPluginPanels = (panelId) => {
    const panels = pluginUiHost.listPanels();
    if (panels.length === 0) return false;
    options.getInput().surfaceModals.push(createPluginPanelsModal(() => pluginUiHost.listPanels(), panelId));
    render();
    return true;
  };

  let sshAttachment: InteractiveSshAttachHandle | undefined;
  if (options.sshSpec) {
    sshAttachment = await attachInteractiveSshTools({
      spec: options.sshSpec,
      toolRegistry: options.toolRegistry,
      checkPermission: options.checkPermission,
      onCleanup: options.onCleanup,
      ...(options.afterSshOverride ? { afterOverride: options.afterSshOverride } : {}),
      notify: (message) => options.notify(message, 'info'),
    });
    wireRemoteMcpSpawner(options.mcpRegistry, sshAttachment, options.onCleanup);
  }

  const emitPendingInlineImages = createInlineImageEmitter({
    accessible: options.accessible,
    getSessionId: () => options.getRuntime().sessionId,
    conversation: options.conversation,
    clearInline: () => options.inlineFrameController?.clearInline(),
    stdout: options.stdout,
  });

  return {
    emitPendingInlineImages,
    ...(sshAttachment ? { sshAttachment } : {}),
  };
}

/**
 * Attach raw stdin routing (filtering terminal theme/palette probe replies),
 * EOF/close exit handlers, SIGINT, resize, and optional extra process listeners.
 */
export function attachInteractiveStreamAndSignals(options: {
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  readonly filterInput: (raw: string) => string;
  readonly routeInput: (data: string) => void;
  readonly onTerminalClosed: () => void;
  readonly onSigint: () => void;
  readonly onResize: () => void;
  readonly onSigterm?: (() => void) | undefined;
  readonly onSighup?: (() => void) | undefined;
  readonly onUnhandledRejection?: ((reason: unknown, promise: Promise<unknown>) => void) | undefined;
}): void {
  options.stdin.on('data', (raw: string) => {
    const data = options.filterInput(raw);
    if (data.length > 0) options.routeInput(data);
  });
  options.stdin.on('end', options.onTerminalClosed);
  options.stdin.on('close', options.onTerminalClosed);
  process.on('SIGINT', options.onSigint);
  if (options.onSigterm) process.on('SIGTERM', options.onSigterm);
  if (options.onSighup) process.on('SIGHUP', options.onSighup);
  if (options.onUnhandledRejection) process.on('unhandledRejection', options.onUnhandledRejection);
  options.stdout.on('resize', options.onResize);
}

