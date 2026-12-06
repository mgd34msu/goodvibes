#!/usr/bin/env bun
import { join } from 'node:path';
import { resolveGoodVibesDaemonHome } from '@goodvibes/engine/platform/platform/config';
import { writeFatalLine } from '@goodvibes/engine/platform/platform/daemon';
import { sanitizeSessionName } from '@goodvibes/engine/platform/platform/sessions';
import { logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { projectIdentityOf } from '@goodvibes/engine/platform/platform/workspace';
import {
  applyConfiguredHitlMode,
  applyTerminalRuntimeConfigDefaults,
  createHerdrSessionReporter,
  createRenderScheduler,
} from '@goodvibes/engine/terminal-shell';
import { announceSettingsIngestionNotices } from '@goodvibes/engine/terminal-shell/cli-config-overrides';
import { createInlineFrameController } from '@goodvibes/engine/terminal-shell/interactive-surface-helpers';
import {
  announceLaunchUpdateLines,
  assertInteractiveTerminalOrExit,
  subscribeWakeWordSetup,
  wireInteractiveModeAndQuestionCard,
  wireInteractivePluginAndReloadContext,
} from '@goodvibes/engine/terminal-shell/interactive-wiring';
import { programNotices } from '@goodvibes/engine/terminal-shell/places';
import { createShellSubmissionPorts } from '@goodvibes/engine/terminal-shell/shell-frame-facts';
import { ShellPassthrough } from '@goodvibes/engine/terminal-shell/shell-passthrough';
import { allowTerminalWrite, installFullScreenTerminalOutputGuard } from '@goodvibes/engine/terminal-shell/terminal-output-guard';
import type { PreparedShellCliRuntime } from './cli/entrypoint.ts';
import { selfUpdateAtLaunch } from './cli/launch-auto-update.ts';
import { reportFatalStartupError } from './cli/tui-startup.ts';
import { readTuiConfigValue, subscribeTuiConfigValue } from './config/host-settings.ts';
import { GOODVIBES_TUI_SURFACE_ROOT } from './config/surface.ts';
import { ActivityAnimation } from './core/activity-animation.ts';
import { resolveFoldedBookmarkLine } from './core/bookmark-navigation.ts';
import { createStreamMetrics, oldestRunningTool, type StreamMetrics } from './core/stream-metrics.ts';
import { createTerminalNotifier } from './core/terminal-notifier.ts';
import { wireTurnEventHandlers } from './core/turn-event-wiring.ts';
import { createUserTurnOwner } from './core/user-turn.ts';
import type { VoiceCaptureIndicatorState } from './core/voice-capture-status.ts';
import { runWakeSetupPlan, wakeSetupRunning } from './core/wake-setup-plan.ts';
import { wireWorkTree } from './core/work-tree-wiring.ts';
import { CommandReadings } from './input/commands/command-readings.ts';
import { wireGuidanceNotices } from './input/commands/guidance-runtime.ts';
import { CommandRunSlot } from './input/commands/test-runtime.ts';
import type { InputHandler } from './input/handler.ts';
import { createDeferredRender } from './renderer/deferred-render.ts';
import { HEADER_GAP_ROWS } from './renderer/header-line.ts';
import { computePromptContentWidth } from './renderer/prompt-content-width.ts';
import { estimateShellFooterHeight } from './renderer/shell-surface.ts';
import {
  ALT_SCREEN_EXIT,
  CLEAR_SCREEN,
  CURSOR_SHOW,
  FOCUS_DISABLE,
  KEYBOARD_EXT_DISABLE,
  MOUSE_DISABLE,
  PASTE_DISABLE,
} from './renderer/terminal-escapes.ts';
import { setActiveThemeName } from './renderer/theme.ts';
import { bootstrapRuntime, type BootstrapContext } from './runtime/bootstrap.ts';
import { createMemoryProvenanceUi, wireInteractionSeams } from './runtime/interaction-seams.ts';
import { buildSharedOrchestratorCoreServices } from './runtime/orchestrator-core-services.ts';
import { installProcessLifecycle } from './runtime/process-lifecycle.ts';
import { wireSessionAmbience } from './runtime/session-ambience-wiring.ts';
import { createSessionContinuityHintsBuilder } from './runtime/session-continuity-hints.ts';
import { wireTuiApprovalCards } from './shell/interactive-approvals.ts';
import { createTuiInteractiveInput, startTuiInteractiveSession } from './shell/interactive-input.ts';
import { createTuiFrameRenderer } from './shell/interactive-render.ts';
import { createTuiPowerChip, createTuiStatusDescriber, wireTuiPlaces } from './shell/interactive-status-and-places.ts';
import { wireTuiTurnAndSubmission } from './shell/interactive-turns.ts';
import { createShellActionOffers } from './shell/retry-affordance.ts';
import type { SessionViews } from './shell/session-views.ts';
import { TranscriptScroll } from './shell/transcript-scroll.ts';
import { wireShellUiOpeners } from './shell/ui-openers.ts';
import { VERSION } from './version.ts';
import { getSharedNotificationFeed } from './views/notifications-feed.ts';

let releaseFailedStartupSession: (() => Promise<void>) | undefined;

async function main(prepared: PreparedShellCliRuntime) {
  const stdout = process.stdout;
  const stdin = process.stdin;
  const { cli, configManager, bootstrapWorkingDir, bootstrapHomeDirectory } = prepared;

  assertInteractiveTerminalOrExit({
    binary: cli.binary,
    stdinIsTTY: stdin.isTTY,
    stdoutIsTTY: stdout.isTTY,
    promptFlag: cli.flags.prompt,
    rawCommand: cli.rawCommand,
    positionals: cli.positionals,
    writeFatalLine,
  });

  stdout.write(`goodvibes v${VERSION} starting…\n`);
  const launchUpdateLines = await selfUpdateAtLaunch({ configManager, stdout });

  const herdrSession = createHerdrSessionReporter();
  let refreshHerdr: () => void = () => {};
  let unsubscribeHerdrHooks: () => void = () => {};
  const closeHerdr = () => {
    unsubscribeHerdrHooks();
    return herdrSession.close();
  };
  releaseFailedStartupSession = closeHerdr;

  const ctx: BootstrapContext = await bootstrapRuntime(stdout, {
    configManager,
    workingDir: bootstrapWorkingDir,
    homeDirectory: bootstrapHomeDirectory,
    daemonHomeDirectory: resolveGoodVibesDaemonHome(bootstrapHomeDirectory),
    toolServersOnFirstUse: Boolean(cli.flags.ssh),
    onHookDispatcherReady: ({ runtime: activeRuntime, surface, hookDispatcher: dispatcher }) => {
      refreshHerdr = () => {
        void herdrSession.update({
          sessionId: activeRuntime.sessionId,
          sessionPath: join(surface.sessionsDir, `${sanitizeSessionName(activeRuntime.sessionId)}.jsonl`),
          busy: dispatcher.activeInvocationCount > 0,
          waitingForOwner: false,
          resumeArgv: ['goodvibes', '--working-dir', bootstrapWorkingDir, '--resume', activeRuntime.sessionId],
        });
      };
      unsubscribeHerdrHooks = dispatcher.onActivity(() => refreshHerdr());
    },
  });
  const {
    conversation,
    orchestrator,
    runtime,
    compositor,
    commandContext,
    uiServices,
    commandRegistry,
    hookDispatcher,
    gitStatusProvider,
    lastGitInfoRef,
    orchestratorRefs,
    setRenderRequest,
    trustPromptRef,
    systemMessageRouter,
  } = ctx;
  const workingDir = ctx.services.workingDirectory;
  const homeDirectory = ctx.services.homeDirectory;
  const { agentManager, modeManager, providerRegistry, secretsManager, subscriptionManager } = ctx.services;

  void herdrSession.update({
    sessionId: runtime.sessionId,
    sessionPath: join(ctx.services.surface.sessionsDir, `${sanitizeSessionName(runtime.sessionId)}.jsonl`),
    busy: orchestrator.isBusy || hookDispatcher.activeInvocationCount > 0,
    waitingForOwner: false,
    resumeArgv: ['goodvibes', '--working-dir', workingDir, '--resume', runtime.sessionId],
  });
  conversation.setSessionMemoryStore(ctx.services.sessionMemoryStore);
  conversation.setSessionLineageTracker(ctx.services.sessionLineageTracker);
  orchestrator.setCoreServices({
    ...buildSharedOrchestratorCoreServices({ services: ctx.services, configManager, providerRegistry }),
    favoritesStore: ctx.services.favoritesStore,
  });
  let activeConversationWidth = stdout.columns || 80;
  conversation.setWidthProvider(() => activeConversationWidth);
  applyConfiguredHitlMode(configManager, modeManager, ctx.services.notificationDispatcher.router);
  applyTerminalRuntimeConfigDefaults(configManager);
  announceLaunchUpdateLines(launchUpdateLines, systemMessageRouter);

  const buildSessionContinuityHints = createSessionContinuityHintsBuilder({ readModels: uiServices.readModels });
  const deferredRender = createDeferredRender();
  const render = deferredRender.render;
  refreshHerdr = render;

  let externalEditorOpen = false;
  const actionOffers = createShellActionOffers();
  const approvals = wireTuiApprovalCards({ ctx, configManager, actionOffers, render });

  const transcript = new TranscriptScroll();
  const streamMetrics: StreamMetrics = createStreamMetrics();
  const getPromptContentWidth = () => computePromptContentWidth(stdout.columns);
  let voiceCaptureStatus: () => VoiceCaptureIndicatorState | null = () => null;
  let sessionViews: SessionViews | null = null;
  let inputRef: InputHandler | null = null;
  let lastHeaderModel = runtime.model;

  const getViewportHeight = (): number => {
    const activeInput = inputRef!;
    if (activeInput.onboardingWizard.active) return stdout.rows || 24;
    const promptLines = activeInput.getVisiblePromptLineCount(getPromptContentWidth());
    const rows = stdout.rows || 24;
    return rows - (sessionViews?.headerRows() ?? 1) - (sessionViews?.active ? 0 : HEADER_GAP_ROWS) - estimateShellFooterHeight(promptLines);
  };
  const scroll = (delta: number) => {
    if (sessionViews?.active) {
      sessionViews.scroll(-delta);
      return;
    }
    transcript.scrollBy(delta, () => Math.max(0, conversation.history.getLineCount() - getViewportHeight()));
  };
  const scrollToLiveBottom = () => {
    transcript.toBottom();
    render();
  };
  const scrollToEnd = (vHeight: number) => transcript.followTail(conversation.history.getLineCount(), vHeight);

  const unsubs: Array<() => void | Promise<void>> = [];
  const shellPassthrough = new ShellPassthrough();
  const activityAnimation = new ActivityAnimation(() => render());
  type FleetNodes = ReturnType<typeof ctx.services.processRegistry.query>['nodes'];
  const readMergedFleetNodes = (): FleetNodes => ctx.services.fleetReadModel.getSnapshot().rows.map((row) => row.node);
  let currentFleet: FleetNodes = readMergedFleetNodes();
  unsubs.push(
    () => shellPassthrough.cancelRunning(),
    () => activityAnimation.dispose(),
    ctx.services.fleetReadModel.subscribe(() => {
      currentFleet = readMergedFleetNodes();
      conversation.workTree.invalidate();
      render();
    }),
  );
  const fleetNodes = (): FleetNodes => currentFleet;

  const workTreeWiring = wireWorkTree({
    conversation,
    events: uiServices.events,
    agentManager,
    fleetNodes,
    pendingCallId: () => approvals.getPending()?.callId,
    turnActive: () => orchestrator.isThinking || orchestrator.isTurnInFlight,
    sessionsDir: ctx.services.surface.sessionsDir,
    sessionId: () => runtime.sessionId,
    requestRender: () => render(),
  });
  unsubs.push(...workTreeWiring.unsubs);

  let recoveryInterval: ReturnType<typeof setInterval> | null = null;
  let stopSpokenOutputForExit: (() => Promise<void>) | null = null;
  const memoryProvenanceUi = createMemoryProvenanceUi({ render: () => render(), memorySpine: ctx.services.memorySpine });

  const isExternalDaemon = () => uiServices.platform.externalServices?.inspect()?.daemonStatus?.mode === 'external';
  const powerChipSource = createTuiPowerChip({ ctx, configManager, homeDirectory, isExternalDaemon, render, unsubs });

  const { modeWords, askContext, ownerQuestionCard, unsubs: modeQuestionUnsubs } = wireInteractiveModeAndQuestionCard({
    program: 'tui',
    configManager,
    shellPaths: ctx.services.shellPaths,
    workingDirectory: workingDir,
    homeDirectory,
    getSessionId: () => runtime.sessionId,
    keys: ctx.services.keybindingsManager,
    render,
    notify: (message) => systemMessageRouter.high(message),
  });
  unsubs.push(
    ...modeQuestionUnsubs,
    getSharedNotificationFeed().subscribe(() => render()),
    subscribeWakeWordSetup({
      configManager,
      voiceSetup: ctx.services.voiceSetup,
      runner: { runWakeSetupPlan, wakeSetupRunning },
      router: systemMessageRouter,
      render,
    }),
  );

  const inlineMode = Boolean(cli.flags.inline || cli.flags.accessible);
  const inlineFrameController = inlineMode ? createInlineFrameController(stdout, { accessible: cli.flags.accessible }) : null;
  const lifecycle = installProcessLifecycle({
    stdin,
    stdout,
    ctx,
    noAltScreen: cli.flags.noAltScreen,
    inlineMode,
    onResize: () => inlineFrameController?.onResize(),
    onBeforeRestore: () => inlineFrameController?.reset(),
    ansi: { CLEAR_SCREEN, ALT_SCREEN_EXIT, PASTE_DISABLE, KEYBOARD_EXT_DISABLE, MOUSE_DISABLE, CURSOR_SHOW, FOCUS_DISABLE },
    getInput: () => inputRef!,
    render: () => renderScheduler.flushNow(),
    getPromptContentWidth,
    getTerminalOutputGuard: () => terminalOutputGuard,
    buildSessionContinuityHints,
    unsubs,
    getRecoveryInterval: () => recoveryInterval,
    setRecoveryInterval: (value) => {
      recoveryInterval = value;
    },
    getStopSpokenOutputForExit: () => stopSpokenOutputForExit,
    releaseSession: closeHerdr,
  });
  commandContext.exit = lifecycle.exitApp;
  commandContext.emitResumeToken = () => lifecycle.emitResumeToken();

  const commandReadings = new CommandReadings(() => runtime.sessionId, () => !lifecycle.isTerminalRestored());
  const testRuns = new CommandRunSlot();
  const evalRuns = new CommandRunSlot();
  commandContext.commandReadings = commandReadings;
  commandContext.testRuns = testRuns;
  commandContext.evalRuns = evalRuns;
  unsubs.push(() => commandReadings.dispose(), () => testRuns.dispose(), () => evalRuns.dispose());

  const terminalNotifier = createTerminalNotifier({
    stdout,
    focusTracker: ctx.services.focusTracker,
    isReleased: () => lifecycle.isTerminalRestored() || externalEditorOpen,
    configGet: (k: string) => readTuiConfigValue(configManager, k),
  });

  const ambience = wireSessionAmbience({
    voiceService: ctx.services.voiceService,
    configManager,
    events: uiServices.events,
    conversation,
    toolLLM: ctx.services.toolLLM,
    orchestrator,
    providerRegistry,
    workingDir,
    getSessionId: () => runtime.sessionId,
    isActive: () => !lifecycle.isTerminalRestored(),
    notify: (message) => systemMessageRouter.high(message),
    render,
  });
  stopSpokenOutputForExit = ambience.stopSpokenOutputForExit;
  const { spokenTurns, scriptableStatusline } = ambience;
  unsubs.push(...ambience.unsubs);

  const turns = wireTuiTurnAndSubmission({
    ctx,
    workingDir,
    shellPassthrough,
    transcript,
    commandReadings,
    testRuns,
    evalRuns,
    spokenTurns,
    actionOffers,
    getInput: () => inputRef!,
    render,
  });

  Object.assign(
    commandContext,
    createShellSubmissionPorts(turns.submitInput, turns.submitTurn, () => spokenTurns.stop(), () => inputRef!.handlePaste()),
  );
  commandContext.getPendingPastes = () => inputRef!.pasteRegistry;
  commandContext.executeCommand = (name, args) => commandRegistry.execute(name, args, commandContext);
  commandContext.platform.externalServices = uiServices.platform.externalServices;
  commandContext.cancelGeneration = turns.cancelGeneration;
  commandContext.cancelSessionWork = () => {
    commandReadings.cancelAll();
  };
  wireInteractionSeams(commandContext, {
    orchestrator,
    powerManager: ctx.services.powerManager,
    readPowerSurface: () => powerChipSource.get(),
    render: () => render(),
    notify: (m) => systemMessageRouter.high(m),
    getActiveToolCallId: () => oldestRunningTool(streamMetrics)?.callId,
    toggleMemoryProvenance: () => memoryProvenanceUi.toggle(),
    hookDispatcher,
    getSessionId: () => runtime.sessionId,
  });
  commandContext.isGenerating = () => orchestrator.isBusy;
  commandContext.restoreDraft = (text) => {
    const activeInput = inputRef!;
    if (activeInput.prompt.length > 0 || text.length === 0) return;
    activeInput.prompt = text;
    activeInput.cursorPos = text.length;
    render();
  };
  const { emitPendingInlineImages, sshAttachment } = await wireInteractivePluginAndReloadContext({
    product: 'goodvibes',
    version: VERSION,
    surfaceRoot: GOODVIBES_TUI_SURFACE_ROOT,
    homeDirectory,
    workingDirectory: workingDir,
    configManager,
    commandContext,
    getInput: () => inputRef!,
    getRuntime: () => runtime,
    conversation,
    pluginUiHost: ctx.pluginUiHost,
    pluginManager: ctx.services.pluginManager,
    hookWorkbench: ctx.services.hookWorkbench,
    hookDispatcher: ctx.hookDispatcher,
    setActiveThemeName,
    invalidateTranscript: () => conversation.clearLineCache(),
    sshSpec: cli.flags.ssh,
    mcpRegistry: ctx.services.mcpRegistry,
    toolRegistry: ctx.toolRegistry,
    checkPermission: (tool, params, signal) => ctx.permissions.check(tool, params, undefined, signal ? { signal } : undefined),
    onCleanup: (cleanup) => unsubs.push(cleanup),
    notify: (message, level) => systemMessageRouter.high(message, level),
    accessible: Boolean(cli.flags.accessible),
    inlineFrameController,
    stdout,
    render,
  });
  if (sshAttachment) {
    const projectRoots = {
      workingDirectory: projectIdentityOf(ctx.services.shellPaths.workingDirectory),
      homeDirectory: ctx.services.shellPaths.homeDirectory,
    };
    void ctx.services.mcpRegistry.connectAll(projectRoots).catch((err: unknown) => {
      logger.warn('MCP auto-connect over SSH failed', { error: summarizeError(err) });
    });
  }
  commandContext.jumpToBookmark = (key: string) => {
    conversation.getDisplayBlocks();
    const block = conversation.getBlockRegistry().find((entry) => entry.collapseKey === key);
    const line = block?.startLine ?? resolveFoldedBookmarkLine(conversation, key);
    if (line === null) {
      systemMessageRouter.high(`[Bookmark] Not found: ${key}`, 'warning');
      render();
      return;
    }
    transcript.jumpTo(line);
    render();
  };
  commandContext.scrollToLine = (line: number) => {
    conversation.getDisplayBlocks();
    transcript.jumpTo(line, Math.max(0, conversation.history.getLineCount() - getViewportHeight()));
    render();
  };
  commandContext.clearScreen = () => {
    compositor.resetDiff();
    allowTerminalWrite(() => stdout.write(CLEAR_SCREEN));
    render();
  };
  commandContext.requestFullRepaint = () => {
    compositor.resetDiff();
    render();
  };
  approvals.wirePermissionRequest(terminalNotifier);

  const inputBundle = createTuiInteractiveInput({
    stdin,
    ctx,
    configManager,
    workingDir,
    homeDirectory,
    lifecycle,
    transcript,
    fleetNodes,
    getViewportHeight,
    getPromptContentWidth,
    getLastHeaderModel: () => lastHeaderModel,
    scroll,
    scrollToLiveBottom,
    scrollToEnd,
    setExternalEditorOpen: (held) => {
      externalEditorOpen = held;
    },
    submitSpeech: turns.submitSpeech,
    render,
    unsubs,
  });
  const { input, views, uiEvents } = inputBundle;
  inputRef = input;
  sessionViews = views;
  voiceCaptureStatus = inputBundle.voiceCaptureStatus;

  const renderFrame = createTuiFrameRenderer({
    stdout,
    ctx,
    configManager,
    workingDir,
    input,
    views,
    uiEvents,
    herdrSession,
    fleetNodes,
    transcript,
    workTreeWiring,
    streamMetrics,
    activityAnimation,
    modeWords,
    powerChipSource,
    memoryProvenanceUi,
    scriptableStatusline,
    actionOffers,
    ownerQuestionCard,
    askContext,
    isExternalDaemon,
    getPromptContentWidth,
    getPendingPermission: approvals.getPending,
    getApprovalQueueSize: approvals.queueSize,
    getSubmissionStatus: turns.getSubmissionStatus,
    getVoiceCaptureStatus: () => voiceCaptureStatus(),
    setActiveConversationWidth: (w) => {
      activeConversationWidth = w;
    },
    setLastHeaderModel: (model) => {
      lastHeaderModel = model;
    },
    emitResumeToken: () => lifecycle.emitResumeToken(),
    inlineFrameController,
    emitPendingInlineImages,
    render,
  });

  let renderRequested = false;
  let renderTimer: ReturnType<typeof setTimeout> | null = null;
  let renderDisposed = false;
  const clearRenderTimer = (): void => {
    if (renderTimer !== null) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
  };
  const rawRenderScheduler = createRenderScheduler(
    () => {
      clearRenderTimer();
      renderRequested = false;
      renderFrame();
    },
    (flush) => {
      if (renderDisposed) return;
      clearRenderTimer();
      renderTimer = setTimeout(() => {
        renderTimer = null;
        flush();
      }, 16);
      renderTimer.unref?.();
    },
    () => renderDisposed || lifecycle.isTerminalRestored() || externalEditorOpen,
  );
  const renderScheduler = {
    schedule: rawRenderScheduler.schedule,
    flushNow: (): void => {
      clearRenderTimer();
      rawRenderScheduler.flushNow();
    },
  };
  unsubs.push(() => {
    renderDisposed = true;
    clearRenderTimer();
  });
  deferredRender.set(() => {
    renderRequested = true;
    renderScheduler.schedule();
  });
  unsubs.push(
    announceSettingsIngestionNotices(configManager, (line, level) => {
      if (!lifecycle.isTerminalRestored()) systemMessageRouter.high(line, level);
    }),
  );
  const terminalOutputGuard = installFullScreenTerminalOutputGuard({
    stdout,
    stderr: process.stderr,
    onCapture: (total) => {
      commandContext.session.runtime.terminalWritesIntercepted = total;
      render();
    },
  });

  setRenderRequest(() => renderScheduler.flushNow());
  orchestratorRefs.requestRender = render;
  commandContext.renderRequest = render;
  commandContext.describeStatus = createTuiStatusDescriber({
    ctx,
    configManager,
    workingDir,
    powerChipSource,
    voiceCaptureStatus: () => voiceCaptureStatus(),
  });

  const uiOpeners = wireShellUiOpeners({
    commandContext,
    input,
    views: ctx.views,
    viewPanelAdapter: ctx.services.panelManager,
    configManager,
    providerRegistry,
    runtime,
    featureFlags: ctx.featureFlags,
    mcpRegistry: ctx.services.mcpRegistry,
    subscriptionManager,
    secretsManager,
    serviceRegistry: ctx.services.serviceRegistry,
    memoryEmbeddingRegistry: ctx.services.memoryEmbeddingRegistry,
    workingDirectory: workingDir,
    homeDirectory,
    getConfiguredProviderIds: ctx._getConfiguredProviderIds,
    getPinned: ctx._getPinned,
    render,
    trustPromptRef,
    onProvidersChanged: (listener) => uiServices.events.providers?.on('PROVIDERS_CHANGED', listener) ?? (() => {}),
  });
  wireTuiPlaces({ ctx, configManager, homeDirectory, input, uiOpeners, render, unsubs });

  const userTurn = createUserTurnOwner({ turns: uiServices.events.turns, sessionId: () => runtime.sessionId });
  const { unsubs: turnUnsubs } = wireTurnEventHandlers({
    userTurn,
    events: uiServices.events,
    conversation,
    runtime,
    orchestrator,
    configManager: {
      get: (key) => readTuiConfigValue(configManager, key),
      subscribe: (key, callback) => subscribeTuiConfigValue(configManager, key, callback),
    },
    providerRegistry,
    systemMessageRouter,
    hookDispatcher,
    surface: ctx.services.surface,
    gitStatusProvider,
    lastGitInfoRef,
    buildSessionContinuityHints,
    render,
    notices: programNotices,
    focusTracker: ctx.services.focusTracker,
    terminalNotifier,
    runtimeBus: uiServices.runtime.runtimeBus,
  });
  unsubs.push(
    () => userTurn.dispose(),
    ...turnUnsubs,
    uiServices.events.turns.on('TURN_COMPLETED', (evt) => memoryProvenanceUi.onTurnCompleted(evt)),
    wireGuidanceNotices(
      commandContext,
      uiServices.events.turns,
      (notification) => {
        ctx.services.notificationDispatcher.dispatch(notification);
      },
      () => orchestrator.lastInputTokens,
    ),
  );

  turns.wireStreamAndRetry({
    streamMetrics,
    userTurn,
    isActive: () => !lifecycle.isTerminalRestored(),
    isApprovalPending: () => approvals.getPending() !== null,
    unsubs,
  });

  startTuiInteractiveSession({
    stdin,
    stdout,
    cli,
    ctx,
    configManager,
    workingDir,
    homeDirectory,
    lifecycle,
    input,
    approvals,
    ownerQuestionCard,
    renderScheduler,
    isRenderRequested: () => renderRequested,
    markComposerKey: inputBundle.markComposerKey,
    buildSessionContinuityHints,
    setRecoveryInterval: (value) => {
      recoveryInterval = value;
    },
    render,
    unsubs,
  });
}

/** Runs the terminal UI for a command line that `prepareShellCliRuntime` left to it. */
export function runInteractive(prepared: PreparedShellCliRuntime): Promise<void> {
  return main(prepared).catch(async (error: unknown) => {
    await releaseFailedStartupSession?.();
    reportFatalStartupError(error);
  });
}
