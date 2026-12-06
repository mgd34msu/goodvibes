#!/usr/bin/env bun
import { envFlag, logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import {
  applyConfiguredHitlMode,
  createHerdrSessionReporter,
  createRenderScheduler,
  installFullScreenTerminalOutputGuard,
  makeFileEditorOpener,
} from '@goodvibes/engine/terminal-shell';
import { createConnectedHost } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-client';
import { announceSettingsIngestionNotices } from '@goodvibes/engine/terminal-shell/cli-config-overrides';
import { createInlineFrameController } from '@goodvibes/engine/terminal-shell/interactive-surface-helpers';
import {
  announceLaunchUpdateLines,
  assertInteractiveTerminalOrExit,
  subscribeWakeWordSetup,
  wireInteractiveModeAndQuestionCard,
  wireInteractivePluginAndReloadContext,
  wrapDelegatedAgentAskCallback,
} from '@goodvibes/engine/terminal-shell/interactive-wiring';
import { createShellSubmissionPorts, createUiEventPublisher } from '@goodvibes/engine/terminal-shell/shell-frame-facts';
import { createDaemonFleetActions } from '@goodvibes/engine/terminal-shell/session-views';
import { keycapLabel } from '@goodvibes/engine/terminal-shell/status-line';
import { listAutomationRunsSince } from './agent/automation-runs-source.ts';
import { agentRuntimeProfileName } from './agent/runtime-profile.ts';
import { attachSpokenTurnModelRouting } from './audio/spoken-turn-model-routing.ts';
import { wireSpokenTurnRuntime } from './audio/spoken-turn-wiring.ts';
import type { PreparedShellCliRuntime } from './cli/entrypoint.ts';
import { selfUpdateAtLaunch } from './cli/launch-auto-update.ts';
import { reportFatalStartupError } from './cli/tui-startup.ts';
import { readAgentHostSetting } from './config/host-settings.ts';
import { GOODVIBES_AGENT_SURFACE_ROOT } from './config/surface.ts';
import { getSharedNotificationFeed } from './core/notifications-feed.ts';
import { ThinkingStallClock, createThrobberSource } from './core/thinking-overlay.ts';
import type { VoiceCaptureIndicatorState } from './core/voice-capture-status.ts';
import { runWakeSetupPlan, wakeSetupRunning } from './core/wake-setup-plan.ts';
import { wireWorkTree } from './core/work-tree-wiring.ts';
import type { InputHandler } from './input/handler.ts';
import { ShellPassthrough } from './input/shell-passthrough.ts';
import { HEADER_GAP_ROWS } from './renderer/header-line.ts';
import { estimateShellFooterHeight } from './renderer/shell-surface.ts';
import { setActiveThemeName } from './renderer/theme.ts';
import { bootstrapRuntime, type BootstrapContext } from './runtime/bootstrap.ts';
import { reachabilityAtLaunch } from './runtime/path-shadow-startup.ts';
import { bindApprovals } from './shell/approvals-binding.ts';
import { buildSkillDraftProposer, createAutonomySurfacing } from './shell/autonomy-surfacing.ts';
import type { PendingPermissionState } from './shell/blocking-input.ts';
import { createCommandContextUi } from './shell/command-context-ui.ts';
import { buildAgentHerdrSessionUpdate } from './shell/herdr-session.ts';
import { createAgentInteractiveInput, startAgentInteractiveSession, wireAgentAmbientSources } from './shell/interactive-input.ts';
import { createAgentInteractiveLifecycle } from './shell/interactive-lifecycle.ts';
import { wireAgentOpenAgentsModal, wireAgentPlacesAndFooterTargets } from './shell/interactive-places.ts';
import { createAgentFrameRenderer } from './shell/interactive-render.ts';
import { wireAgentTurnAndSubmission } from './shell/interactive-turns.ts';
import { SessionViews } from './shell/session-views.ts';
import { installFocusModeExitGuard, wrapRequestPermissionWithApprovalAlert } from './shell/terminal-focus-mode.ts';
import { getTerminalSize } from './shell/terminal-size.ts';
import { createTranscriptNavigators } from './shell/transcript-navigation.ts';
import { TranscriptScroll } from './shell/transcript-scroll.ts';
import { wireShellUiOpeners, type WiredShellUiOpeners } from './shell/ui-openers.ts';
import { installAgentToolPolicyGuard } from './tools/agent-tool-policy-guard.ts';
import { writeFatalLine } from './utils/fatal-boot-write.ts';
import { VERSION } from './version.ts';

let releaseFailedStartupSession: (() => Promise<void>) | undefined;
let restoreTerminalAfterFailedStartup: (() => void) | undefined;

async function main(prepared: PreparedShellCliRuntime) {
  const stdout = process.stdout;
  const stdin = process.stdin;
  installFocusModeExitGuard(stdout);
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

  const launchUpdateLines = await selfUpdateAtLaunch({ configManager, stdout });
  const reachabilityLines = await reachabilityAtLaunch({ stdout });

  const herdrSession = createHerdrSessionReporter();
  let refreshHerdr = (): void => {};
  let unsubscribeHookActivity = (): void => {};
  const closeHerdr = (): Promise<void> => {
    unsubscribeHookActivity();
    return herdrSession.close();
  };
  releaseFailedStartupSession = closeHerdr;

  const ctx: BootstrapContext = await bootstrapRuntime(stdout, {
    configManager,
    workingDir: bootstrapWorkingDir,
    homeDirectory: bootstrapHomeDirectory,
    onHookDispatcherReady: (source) => {
      refreshHerdr = () => {
        void herdrSession.update(
          buildAgentHerdrSessionUpdate({ ...source, orchestrator: { isBusy: true, isThinking: false }, workingDir: bootstrapWorkingDir }),
        );
      };
      unsubscribeHookActivity = source.hookDispatcher.onActivity(() => refreshHerdr());
    },
  });
  const {
    conversation,
    orchestrator,
    runtime,
    toolRegistry,
    compositor,
    commandContext,
    uiServices,
    commandRegistry,
    hookDispatcher,
    orchestratorRefs,
    setRenderRequest,
    permissionPromptRef,
    systemMessageRouter,
  } = ctx;
  const workingDir = ctx.services.workingDirectory;
  const homeDirectory = ctx.services.homeDirectory;
  const runtimeHomeName = agentRuntimeProfileName(ctx.services.shellPaths.homeDirectory);
  const { approvalBroker, agentManager, modeManager, processManager, providerRegistry, secretsManager, subscriptionManager } = ctx.services;

  void herdrSession.update(
    buildAgentHerdrSessionUpdate({ runtime, surface: ctx.services.surface, orchestrator, hookDispatcher, workingDir }),
  );
  conversation.setSessionMemoryStore(ctx.services.sessionMemoryStore);
  conversation.setSessionLineageTracker(ctx.services.sessionLineageTracker);
  orchestrator.setCoreServices({
    configManager,
    providerRegistry,
    favoritesStore: ctx.services.favoritesStore,
    planManager: ctx.services.planManager,
    sessionMemoryStore: ctx.services.sessionMemoryStore,
    sessionLineageTracker: ctx.services.sessionLineageTracker,
    idempotencyStore: ctx.services.idempotencyStore,
    helperModel: ctx.services.helperModel,
  });
  let activeConversationWidth = getTerminalSize(stdout).width;
  conversation.setWidthProvider(() => activeConversationWidth);

  announceLaunchUpdateLines(launchUpdateLines, systemMessageRouter);
  for (const line of reachabilityLines) systemMessageRouter.high(`[Install] ${line}`);
  applyConfiguredHitlMode(configManager, modeManager);

  let renderFrame: () => void = () => {};
  let renderTimer: ReturnType<typeof setTimeout> | null = null;
  let renderDisposed = false;
  let isRenderReleased: () => boolean = () => renderDisposed;
  const renderScheduler = createRenderScheduler(
    () => {
      renderTimer = null;
      renderFrame();
    },
    (flush) => {
      if (renderDisposed) return;
      renderTimer = setTimeout(() => {
        renderTimer = null;
        flush();
      }, 16);
      renderTimer.unref?.();
    },
    () => renderDisposed || isRenderReleased(),
  );
  const disposeRenderScheduler = (): void => {
    renderDisposed = true;
    if (renderTimer !== null) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
  };
  const render = (): void => {
    renderScheduler.schedule();
  };

  let pendingPermission: PendingPermissionState | null = null;
  const approvalsBinding = bindApprovals({
    broker: approvalBroker,
    approvalsView: ctx.services.approvalsView,
    render: () => render(),
    getPending: () => pendingPermission,
    setPending: (next) => {
      pendingPermission = next;
    },
    onResolveFailed: (error) =>
      systemMessageRouter.high(
        `[Approval] Your answer was not recorded: ${summarizeError(error)}. The request is still waiting; answer it again.`,
        'error',
      ),
  });

  let streamTokenSpeed = 0;
  const mainTurnBusy = (): boolean => orchestrator.isTurnActive;
  const thinkingClock = new ThinkingStallClock();
  const transcript = new TranscriptScroll();
  const shellPassthrough = new ShellPassthrough();
  let inputRef: InputHandler | null = null;

  const automationHost = createConnectedHost({ configManager, homeDirectory });
  const autonomy = createAutonomySurfacing({
    shellPaths: ctx.services.shellPaths,
    listAutomationRunsSince: (since, signal) => listAutomationRunsSince(automationHost, since, { signal }),
    listApprovals: approvalsBinding.listApprovals,
    describeApprovalsUnavailable: approvalsBinding.describeApprovalsUnavailable,
    getTasksSnapshot: () => uiServices.readModels.tasks.getSnapshot().tasks,
    router: {
      high: (message) => systemMessageRouter.high(message),
      low: (message) => systemMessageRouter.low(message),
    },
    render: () => render(),
    onAwayDigest: buildSkillDraftProposer(toolRegistry, ctx),
    isIdle: () => !mainTurnBusy() && pendingPermission === null,
  });

  const getPromptContentWidth = () => Math.max(1, getTerminalSize(stdout).width - 9);
  let voiceCaptureStatus: () => VoiceCaptureIndicatorState | null = () => null;

  const sessionFleetActions = createDaemonFleetActions({
    hasLocalAgent: (id) => Boolean(agentManager.getStatus(id)),
    hasLocalNode: (id) => Boolean(ctx.services.processRegistry.getNode(id)),
    localSteer: (id, text) => ctx.services.processRegistry.steer(id, text),
    localKill: (id, opts) => ctx.services.processRegistry.kill(id, opts),
    fleetNodes: () => ctx.services.fleetUnion.nodes(),
    daemonVerbs: ctx.services.daemonVerbs,
  });

  const sessionViews = new SessionViews({
    conversation,
    agentManager,
    processManager,
    fleetNodes: () => ctx.services.fleetUnion.nodes(),
    steer: (id, text) => sessionFleetActions.steer(id, text),
    killAgent: (id) => sessionFleetActions.kill(id, { cascade: true }),
    mainBusy: mainTurnBusy,
    mainModel: () => providerRegistry.getCurrentModel().id,
    promptText: () => inputRef!.prompt,
    sessionKeys: () => ({
      next: keycapLabel(ctx.services.keybindingsManager.getComboLabel('next-session')) ?? '',
      previous: keycapLabel(ctx.services.keybindingsManager.getComboLabel('previous-session')) ?? '',
    }),
    requestRender: () => render(),
  });
  commandContext.openSessionView = (target) => sessionViews.open(target);
  const getViewportHeight = (): number =>
    getTerminalSize(stdout).height
    - sessionViews.headerRows()
    - (sessionViews.active ? 0 : HEADER_GAP_ROWS)
    - estimateShellFooterHeight(inputRef!.getVisiblePromptLineCount(getPromptContentWidth()));

  const scroll = (delta: number) => {
    if (sessionViews.active) {
      sessionViews.scroll(-delta);
      return;
    }
    conversation.releaseBlockFocus();
    transcript.scrollBy(delta, () => Math.max(0, conversation.history.getLineCount() - getViewportHeight()));
  };
  const scrollToEnd = (vHeight: number) => transcript.followTail(conversation.history.getLineCount(), vHeight);

  const unsubs: Array<() => void> = [
    disposeRenderScheduler,
    () => shellPassthrough.cancelRunning(),
    () => sessionViews.dispose(),
    ctx.services.fleetUnion.subscribe(() => {
      conversation.workTree.invalidate();
      render();
    }),
  ];
  const ambient = wireAgentAmbientSources({ ctx, configManager, workingDir, automationHost, render: () => render(), unsubs });

  const { modeWords, askContext, ownerQuestionCard, unsubs: modeQuestionUnsubs } = wireInteractiveModeAndQuestionCard({
    program: 'agent',
    configManager,
    shellPaths: ctx.services.shellPaths,
    workingDirectory: workingDir,
    homeDirectory,
    getSessionId: () => runtime.sessionId,
    keys: ctx.services.keybindingsManager,
    render: () => render(),
    notify: (message) => systemMessageRouter.high(message),
  });
  unsubs.push(...modeQuestionUnsubs, getSharedNotificationFeed().subscribe(() => queueMicrotask(render)));

  const workTreeWiring = wireWorkTree({
    conversation,
    events: uiServices.events,
    agentManager,
    fleetNodes: () => ctx.services.fleetUnion.nodes(),
    pendingCallId: () => pendingPermission?.callId,
    turnActive: mainTurnBusy,
    sessionsDir: ctx.services.surface.sessionsDir,
    sessionId: () => runtime.sessionId,
    requestRender: () => render(),
  });
  const throbberSource = createThrobberSource(
    uiServices.events.tools,
    () => ctx.services.contextAccountingHolder.getSource()?.getCompactionState().isCompacting === true,
  );
  unsubs.push(
    ...workTreeWiring.unsubs,
    ...throbberSource.unsubs,
    uiServices.events.turns.on('STREAM_RETRY', (event) => {
      thinkingClock.noteReconnect(event.attempt, event.maxAttempts);
      render();
    }),
    uiServices.events.providers.on('PROVIDER_WARNING', (warning) => {
      systemMessageRouter.high(warning.message);
      render();
    }),
  );

  let stopSpokenOutputForExit: (() => Promise<void>) | null = null;
  let externalEditorOpen = false;
  const inlineMode = Boolean(cli.flags.inline || cli.flags.accessible);
  const inlineFrameController = inlineMode ? createInlineFrameController(stdout, { accessible: cli.flags.accessible }) : null;

  let turns: ReturnType<typeof wireAgentTurnAndSubmission>;
  const lifecycle = createAgentInteractiveLifecycle({
    stdin,
    stdout,
    ctx,
    configManager,
    workingDir,
    noAltScreen: cli.flags.noAltScreen,
    inlineMode,
    inlineFrameController,
    closeHerdr,
    unsubs,
    getInput: () => inputRef!,
    getPromptContentWidth,
    getStopSpokenOutputForExit: () => stopSpokenOutputForExit,
    stopAutonomy: () => autonomy.stop(),
    detachHostedSession: () => turns.remoteConversation.detachHostedSession(),
    getShellCommandsRunning: () => turns.getShellCommandsRunning(),
    getPendingPermission: () => pendingPermission,
    mainTurnBusy,
    render: () => render(),
    onRestoreReady: (handBack) => {
      restoreTerminalAfterFailedStartup = handBack;
    },
  });
  isRenderReleased = () => lifecycle.isExiting() || externalEditorOpen;

  const spokenTurns = wireSpokenTurnRuntime({
    voiceService: ctx.services.voiceService,
    configManager,
    events: uiServices.events,
    notify: (message) => {
      systemMessageRouter.high(message);
      render();
    },
  });
  stopSpokenOutputForExit = () => spokenTurns.stopForExit();
  unsubs.push(
    ...spokenTurns.unsubs,
    attachSpokenTurnModelRouting({
      orchestrator,
      providerRegistry,
      configManager,
      notify: (message) => {
        systemMessageRouter.high(message);
        render();
      },
    }),
  );

  turns = wireAgentTurnAndSubmission({
    ctx,
    configManager,
    workingDir,
    disableHostedRouting: Boolean(cli.flags.ssh),
    shellPassthrough,
    transcript,
    spokenTurns,
    getInput: () => inputRef!,
    render: () => render(),
    unsubs,
  });

  const { jumpToBookmark, scrollToLine } = createTranscriptNavigators({
    conversation,
    getViewportHeight,
    setScrollTop: (line) => {
      conversation.releaseBlockFocus();
      transcript.jumpTo(line);
    },
    render: () => render(),
    notify: (message) => systemMessageRouter.high(message),
  });

  Object.assign(
    commandContext,
    createShellSubmissionPorts(turns.submitComposerText, turns.submitTurn, () => spokenTurns.stop(), () => inputRef!.handlePaste()),
  );
  const { emitPendingInlineImages } = await wireInteractivePluginAndReloadContext({
    product: 'goodvibes-agent',
    version: VERSION,
    surfaceRoot: GOODVIBES_AGENT_SURFACE_ROOT,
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
    invalidateTranscript: () => conversation.invalidateRenderedLines(),
    sshSpec: cli.flags.ssh,
    mcpRegistry: ctx.services.mcpRegistry,
    toolRegistry: ctx.toolRegistry,
    checkPermission: (tool, params, signal) => ctx.permissions.check(tool, params, undefined, signal ? { signal } : undefined),
    afterSshOverride: (sshTarget, overridden) => {
      installAgentToolPolicyGuard(ctx.toolRegistry, {
        sshOverriddenTools: new Set<string>(overridden),
        sshRemoteRoot: sshTarget.remoteCwd ?? '/',
      });
    },
    onCleanup: (cleanup) => unsubs.push(cleanup),
    notify: (message, level) => systemMessageRouter.high(message, level),
    accessible: Boolean(cli.flags.accessible),
    inlineFrameController,
    stdout,
    render: () => render(),
  });

  commandContext.executeCommand = (name, args) => commandRegistry.execute(name, args, commandContext);
  commandContext.cancelGeneration = turns.cancelGeneration;
  commandContext.isGenerating = () => orchestrator.isBusy;
  commandContext.jumpToBookmark = jumpToBookmark;
  commandContext.scrollToLine = scrollToLine;
  commandContext.openFileInEditor = makeFileEditorOpener({
    stdin,
    terminal: lifecycle.terminalLifecycle,
    repaint: () => {
      compositor.resetDiff();
      render();
    },
    setHeld: (held) => {
      externalEditorOpen = held;
    },
    cwd: workingDir,
    env: process.env,
    notify: (m) => systemMessageRouter.high(m),
  });

  const commandUi = createCommandContextUi({
    compositor,
    stdout,
    render: () => render(),
    terminalWidth: () => getTerminalSize(stdout).width,
    setPendingPermission: (pending) => {
      pendingPermission = pending;
    },
  });
  commandContext.clearScreen = commandUi.clearScreen;
  wireAgentOpenAgentsModal({
    ctx,
    getInput: () => inputRef!,
    sessionViews,
    getPendingPermission: () => pendingPermission,
    render: () => render(),
  });

  const showPermissionCard = commandUi.requestPermission as typeof permissionPromptRef.requestPermission;
  permissionPromptRef.requestPermission = wrapRequestPermissionWithApprovalAlert(
    (request, options) =>
      new Promise((resolve, reject) => {
        const wrappedResolve = wrapDelegatedAgentAskCallback({
          bus: ctx.services.runtimeBus,
          sessionId: runtime.sessionId,
          request,
          resolve,
        });
        void showPermissionCard(request, options).then(wrappedResolve, reject);
      }),
    { focusTracker: ctx.services.focusTracker, configGet: (key) => readAgentHostSetting(configManager, key), conversation },
  );

  const inputBundle = createAgentInteractiveInput({
    ctx,
    configManager,
    workingDir,
    homeDirectory,
    transcript,
    sessionViews,
    getViewportHeight,
    getPromptContentWidth,
    scroll,
    scrollToEnd,
    exitApp: lifecycle.exitApp,
    submitSpeech: turns.submitSpeech,
    render: () => render(),
    unsubs,
  });
  const { input } = inputBundle;
  inputRef = input;
  voiceCaptureStatus = inputBundle.voiceCaptureStatus;

  let settingsProgram: WiredShellUiOpeners['settings'] | undefined;
  wireAgentPlacesAndFooterTargets({
    ctx,
    configManager,
    homeDirectory,
    automationHost,
    input,
    getSettingsProgram: () => settingsProgram,
    render: () => render(),
    unsubs,
  });
  unsubs.push(
    subscribeWakeWordSetup({
      configManager,
      voiceSetup: ctx.services.voiceSetup,
      runner: { runWakeSetupPlan, wakeSetupRunning },
      router: systemMessageRouter,
      render: () => render(),
    }),
  );

  const uiEvents = createUiEventPublisher(ctx.services.runtimeBus, () => runtime.sessionId);
  renderFrame = createAgentFrameRenderer({
    stdout,
    ctx,
    configManager,
    workingDir,
    runtimeHomeName,
    paintWindow: lifecycle.paintWindow,
    getInput: () => input,
    sessionViews,
    uiEvents,
    herdrSession,
    transcript,
    workTreeWiring,
    thinkingClock,
    throbberSource,
    modeWords,
    ownerQuestionCard,
    askContext,
    mainTurnBusy,
    isExternalEditorOpen: () => externalEditorOpen,
    getStreamTokenSpeed: () => streamTokenSpeed,
    getHostedToolPreview: () => turns.remoteConversation.hostedToolPreview(),
    getPendingPermission: () => pendingPermission,
    getWaitingApprovalCount: () => commandUi.waitingCount(),
    getOpenedAsProject: ambient.getOpenedAsProject,
    getGitInfo: ambient.getGitInfo,
    getPowerChip: ambient.currentPowerChip,
    getVoiceCaptureStatus: () => voiceCaptureStatus(),
    getPromptContentWidth,
    setActiveConversationWidth: (w) => {
      activeConversationWidth = w;
    },
    emitResumeToken: () => lifecycle.terminalLifecycle.emitResumeToken(),
    inlineFrameController,
    emitPendingInlineImages,
    requestSelfRender: render,
  });

  unsubs.push(
    announceSettingsIngestionNotices(configManager, (line, level) => {
      if (!lifecycle.isExiting()) systemMessageRouter.high(line, level);
    }),
  );
  lifecycle.setTerminalOutputGuard(installFullScreenTerminalOutputGuard({ stdout, stderr: process.stderr }));

  refreshHerdr = render;
  unsubs.push(ctx.services.processRegistry.subscribe(() => refreshHerdr()));
  setRenderRequest(render);
  orchestratorRefs.requestRender = render;
  commandContext.renderRequest = render;

  settingsProgram = wireShellUiOpeners({
    commandContext,
    input,
    conversation,
    configManager,
    providerRegistry,
    runtime,
    featureFlags: ctx.featureFlags,
    mcpRegistry: ctx.services.mcpRegistry,
    subscriptionManager,
    secretsManager,
    serviceRegistry: ctx.services.serviceRegistry,
    workingDirectory: workingDir,
    homeDirectory,
    getConfiguredProviderIds: ctx._getConfiguredProviderIds,
    getPinned: ctx._getPinned,
    render,
    onProvidersChanged: (listener) => uiServices.events.providers?.on('PROVIDERS_CHANGED', listener) ?? (() => {}),
  }).settings;

  startAgentInteractiveSession({
    stdin,
    stdout,
    cli,
    ctx,
    configManager,
    workingDir,
    homeDirectory,
    lifecycle,
    input,
    ownerQuestionCard,
    autonomy,
    getPendingPermission: () => pendingPermission,
    setPendingPermission: (next) => {
      pendingPermission = next;
    },
    isHostedTurn: (turnId) => turns.remoteConversation.isHostedTurn?.(turnId) ?? false,
    onStreamSpeedUpdate: (speed) => {
      streamTokenSpeed = speed;
    },
    render,
    unsubs,
  });
}

/** Runs the terminal UI for a command line that `prepareShellCliRuntime` left to it. */
export function runInteractive(prepared: PreparedShellCliRuntime): Promise<void> {
  return main(prepared).catch(async (err: unknown) => {
    try {
      restoreTerminalAfterFailedStartup?.();
    } catch {
      /* best effort before the fatal report */
    }
    await releaseFailedStartupSession?.();
    reportFatalStartupError(
      err,
      { binary: 'goodvibes-agent', debug: envFlag(process.env['GOODVIBES_AGENT_DEBUG']) },
      {
        logError: (message, context) => logger.error(message, context),
        writeStderr: writeFatalLine,
        exit: (code) => process.exit(code),
      },
    );
  });
}
