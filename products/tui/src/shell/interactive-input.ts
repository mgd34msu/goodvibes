/**
 * TUI interactive InputHandler construction, SessionViews wiring, external
 * editor openers, voice-capture wiring, and splash options initialization.
 */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { installTerminalExitGuards, type RenderScheduler } from '@goodvibes/engine/terminal-shell';
import {
  attachInteractiveStreamAndSignals,
  wireCustomThemeHotReload,
} from '@goodvibes/engine/terminal-shell/interactive-wiring';
import type { OwnerQuestionCard } from '@goodvibes/engine/terminal-shell/question-card';
import { whenCrashSnapshotFound } from '@goodvibes/engine/terminal-shell/session-crash-recovery';
import { createUiEventPublisher } from '@goodvibes/engine/terminal-shell/shell-frame-facts';
import { createDaemonFleetActions } from '@goodvibes/engine/terminal-shell/session-views';
import { keycapLabel } from '@goodvibes/engine/terminal-shell/status-line';
import { allowTerminalWrite } from '@goodvibes/engine/terminal-shell/terminal-output-guard';
import { readLastSessionPointer } from '@/runtime/index.ts';
import type { PreparedShellCliRuntime } from '../cli/entrypoint.ts';
import { applyInitialTuiCliState } from '../cli/tui-startup.ts';
import type { VoiceCaptureIndicatorState } from '../core/voice-capture-status.ts';
import { makeComposerEditorOpener, makeFileEditorOpener } from '../input/composer-editor.ts';
import { InputHandler } from '../input/handler.ts';
import { installBackgroundThemeProbe } from '../renderer/terminal-bg-probe.ts';
import { registerThemeRefresh, setActiveThemeName } from '../renderer/theme.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import type { installProcessLifecycle } from '../runtime/process-lifecycle.ts';
import { startRecoveryAutosave } from '../runtime/recovery-autosave.ts';
import { buildRecoveryOfferWiring, offerCrashSnapshotOnOpen } from '../runtime/recovery-offer-wiring.ts';
import type { createSessionContinuityHintsBuilder } from '../runtime/session-continuity-hints.ts';
import { handleBlockingShellInput } from './blocking-input.ts';
import type { TuiApprovalCardsHandle } from './interactive-approvals.ts';
import type { createOwnerSubmission } from './owner-submission.ts';
import { SessionViews } from './session-views.ts';
import type { TranscriptScroll } from './transcript-scroll.ts';
import { installVoiceCapture } from './voice-capture-shell.ts';

const TYPING_IDLE_MS = 3_000;

export interface TuiInteractiveInputBundle {
  readonly input: InputHandler;
  readonly views: SessionViews;
  readonly uiEvents: ReturnType<typeof createUiEventPublisher>;
  readonly voiceCaptureStatus: () => VoiceCaptureIndicatorState | null;
  readonly markComposerKey: () => void;
}

export function createTuiInteractiveInput(deps: {
  readonly stdin: NodeJS.ReadStream;
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly homeDirectory: string;
  readonly lifecycle: ReturnType<typeof installProcessLifecycle>;
  readonly transcript: TranscriptScroll;
  readonly fleetNodes: () => ReturnType<BootstrapContext['services']['processRegistry']['query']>['nodes'];
  readonly getViewportHeight: () => number;
  readonly getPromptContentWidth: () => number;
  readonly getLastHeaderModel: () => string;
  readonly scroll: (delta: number) => void;
  readonly scrollToLiveBottom: () => void;
  readonly scrollToEnd: (vHeight: number) => void;
  readonly setExternalEditorOpen: (held: boolean) => void;
  readonly submitSpeech: ReturnType<typeof createOwnerSubmission>['submitSpeech'];
  readonly render: () => void;
  readonly unsubs: Array<() => void | Promise<void>>;
}): TuiInteractiveInputBundle {
  const {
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
    getLastHeaderModel,
    scroll,
    scrollToLiveBottom,
    scrollToEnd,
    setExternalEditorOpen,
    submitSpeech,
    render,
    unsubs,
  } = deps;
  const {
    conversation,
    orchestrator,
    runtime,
    toolRegistry,
    compositor,
    selection,
    commandContext,
    uiServices,
    commandRegistry,
    inputHistory,
    orchestratorRefs,
    systemMessageRouter,
  } = ctx;
  const { agentManager, modeManager, processManager, providerRegistry, secretsManager, subscriptionManager } = ctx.services;

  const input = new InputHandler(
    () => render(),
    selection,
    () => transcript.top,
    getViewportHeight,
    () => conversation.history,
    scroll,
    lifecycle.exitApp,
    {
      agents: { agentManager, agentMessageBus: ctx.services.agentMessageBus, contractRunner: ctx.services.contractRunner },
      providers: { benchmarkStore: ctx.services.benchmarkStore, favoritesStore: ctx.services.favoritesStore, providerRegistry },
      platform: {
        configManager: ctx.services.configManager,
        localUserAuthManager: ctx.services.localUserAuthManager,
        mcpRegistry: ctx.services.mcpRegistry,
        serviceRegistry: ctx.services.serviceRegistry,
        surfaceRegistry: ctx.services.surfaceRegistry,
        subscriptionManager,
        secretsManager,
        pairingTokens: ctx.services.pairingTokens,
        tokenAuditor: ctx.services.tokenAuditor,
        replayEngine: ctx.services.replayEngine,
        webhookNotifier: ctx.services.webhookNotifier,
        policyRuntimeState: ctx.services.policyRuntimeState,
        externalServices: uiServices.platform.externalServices,
        focusTracker: ctx.services.focusTracker,
      },
      shell: {
        bookmarkManager: ctx.services.bookmarkManager,
        keybindingsManager: ctx.services.keybindingsManager,
        processManager,
        profileManager: ctx.services.profileManager,
      },
      sessions: {
        sessionManager: ctx.services.sessionManager,
        sessionBroker: uiServices.sessions.sessionBroker,
        sessionOrchestration: ctx.services.sessionOrchestration,
        sessionMemoryStore: ctx.services.sessionMemoryStore,
      },
      environment: { workingDirectory: workingDir, homeDirectory, shellPaths: ctx.services.shellPaths },
    },
  );

  let lastComposerKeyAt = 0;
  ctx.services.notificationDispatcher.setTypingProbe(
    () => modeManager.getHITLPreset().quietWhileTyping && input.prompt.length > 0 && Date.now() - lastComposerKeyAt < TYPING_IDLE_MS,
  );
  orchestratorRefs.getViewportHeight = getViewportHeight;
  orchestratorRefs.scrollToEnd = scrollToEnd;

  const sessionFleetActions = createDaemonFleetActions({
    hasLocalAgent: (id) => Boolean(agentManager.getStatus(id)),
    hasLocalNode: (id) => Boolean(ctx.services.processRegistry.getNode(id)),
    localSteer: (id, text) => ctx.views.fleet.readModel.steer(id, text),
    localKill: (id, opts) => ctx.views.fleet.readModel.kill(id, opts),
    fleetNodes,
    daemonVerbs: ctx.services.daemonVerbs,
  });

  const views = new SessionViews({
    conversation,
    agentManager,
    processManager,
    fleetNodes,
    steer: (id, text) => sessionFleetActions.steer(id, text),
    killAgent: (id) => sessionFleetActions.kill(id, { cascade: true }),
    mainBusy: () => orchestrator.isThinking || orchestrator.isTurnInFlight,
    mainModel: getLastHeaderModel,
    promptText: () => input.prompt,
    sessionKeys: () => ({
      next: keycapLabel(ctx.services.keybindingsManager.getComboLabel('next-session')) ?? '',
      previous: keycapLabel(ctx.services.keybindingsManager.getComboLabel('previous-session')) ?? '',
    }),
    requestRender: () => render(),
  });
  input.sessionView = views;
  const uiEvents = createUiEventPublisher(uiServices.runtime.runtimeBus, () => runtime.sessionId);
  unsubs.push(() => views.dispose());
  input.transcriptScroll = { scrolledBack: () => transcript.scrolledBack && !views.active, toBottom: scrollToLiveBottom };
  commandContext.openSessionView = (target) => views.open(target);

  input.setCommandRegistry(commandRegistry, commandContext);
  const editorCommon = {
    stdin,
    terminal: lifecycle,
    repaint: () => {
      compositor.resetDiff();
      render();
    },
    setHeld: setExternalEditorOpen,
    cwd: workingDir,
    env: process.env,
    notify: (m: string) => systemMessageRouter.high(m),
  };
  commandContext.openComposerEditor = makeComposerEditorOpener({ ...editorCommon, buffer: input });
  commandContext.openFileInEditor = makeFileEditorOpener(editorCommon);
  input.setConversationManager(conversation);
  input.setContentWidth(getPromptContentWidth());
  input.filePicker.setOnUpdate(() => render());
  input.setHistory(inputHistory);

  const voiceCaptureStatus = installVoiceCapture({
    configManager,
    shellPaths: ctx.services.shellPaths,
    homeDirectory,
    sessionId: ctx.runtime.sessionId,
    commandContext,
    unsubs,
    buffer: input,
    subscribeFocusGained: (listener) => ctx.services.focusTracker.onFocusGained(listener),
    submitInput: submitSpeech,
    notify: (m) => {
      systemMessageRouter.high(m);
      render();
    },
    render: () => render(),
  });

  conversation.splashOptions = {
    workingDir,
    get model() {
      return runtime.model;
    },
    get provider() {
      return runtime.provider;
    },
    toolCount: toolRegistry.list().length,
    lastSessionId: readLastSessionPointer({ surface: ctx.services.surface }) ?? undefined,
    commandPaletteKey: ctx.services.keybindingsManager.getComboLabel('command-palette'),
  };

  return {
    input,
    views,
    uiEvents,
    voiceCaptureStatus,
    markComposerKey: () => {
      lastComposerKeyAt = Date.now();
    },
  };
}

/**
 * Enter raw/alt terminal mode, install theme probe + crash-recovery offer,
 * attach stdin/signal handlers, paint the initial frame, and start autosave.
 */
export function startTuiInteractiveSession(deps: {
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  readonly cli: PreparedShellCliRuntime['cli'];
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly homeDirectory: string;
  readonly lifecycle: ReturnType<typeof installProcessLifecycle>;
  readonly input: InputHandler;
  readonly approvals: TuiApprovalCardsHandle;
  readonly ownerQuestionCard: OwnerQuestionCard;
  readonly renderScheduler: RenderScheduler;
  readonly isRenderRequested: () => boolean;
  readonly markComposerKey: () => void;
  readonly buildSessionContinuityHints: ReturnType<typeof createSessionContinuityHintsBuilder>;
  readonly setRecoveryInterval: (interval: ReturnType<typeof setInterval> | null) => void;
  readonly render: () => void;
  readonly unsubs: Array<() => void | Promise<void>>;
}): void {
  const {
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
    isRenderRequested,
    markComposerKey,
    buildSessionContinuityHints,
    setRecoveryInterval,
    render,
    unsubs,
  } = deps;
  const {
    conversation,
    orchestrator,
    runtime,
    compositor,
    commandContext,
    commandRegistry,
    trustPromptRef,
    _writeLastSessionPointer: writeLastSessionPointer,
    systemMessageRouter,
  } = ctx;

  installTerminalExitGuards(lifecycle, { onExit: lifecycle.exitListener }).startTerminalSession({
    registerFaults: () => {
      process.on('uncaughtException', lifecycle.uncaughtExceptionHandler);
      process.on('SIGTERM', lifecycle.terminationSignalHandler);
      process.on('SIGHUP', lifecycle.terminationSignalHandler);
    },
    enableRawMode: () => stdin.setRawMode(true),
    prepareInput: () => {
      stdin.resume();
      stdin.setEncoding('utf8');
    },
    enter: () => lifecycle.enterTerminal(),
  });
  registerThemeRefresh(() => conversation.clearLineCache());
  unsubs.push(
    wireCustomThemeHotReload({
      homeDirectory,
      workingDirectory: workingDir,
      configManager,
      setActiveThemeName,
      invalidateTranscript: () => conversation.clearLineCache(),
      render,
    }),
  );

  const recoveryOffer = buildRecoveryOfferWiring({
    surface: ctx.services.surface,
    sessionManager: ctx.services.sessionManager,
    runtime,
    conversation,
    commandContext,
    writeLastSessionPointer,
    sessionSpine: ctx._sessionSpine,
    project: workingDir,
    say: (line, level) => systemMessageRouter.userAction(line, level),
    render,
  });
  unsubs.push(whenCrashSnapshotFound(conversation, offerCrashSnapshotOnOpen(recoveryOffer)));

  const dispatchInput = (data: string): void => {
    const blocking = handleBlockingShellInput({
      data,
      pendingPermission: approvals.getPending(),
      render,
      abortTurn: () => orchestrator.abort(),
      composerEmpty: input.prompt.length === 0,
    });
    approvals.setPending(blocking.pendingPermission);
    approvals.nextCard();
    if (blocking.handled) return;
    if (recoveryOffer.handleKey(data, input.prompt.length === 0)) return;
    if (input.prompt.length === 0 && ownerQuestionCard.handleInput(data)) return;
    markComposerKey();
    input.feed(data);
  };
  const routeInput = (data: string): void => {
    dispatchInput(data);
    if (isRenderRequested()) renderScheduler.flushNow();
  };
  const themeProbe = installBackgroundThemeProbe({
    configManager,
    isTTY: Boolean(stdout.isTTY),
    writeQuery: (b) => allowTerminalWrite(() => stdout.write(b)),
    requestRepaint: () => {
      compositor.resetDiff();
      render();
    },
    probePalette: true,
    forwardInput: (b) => routeInput(b),
    subscribeResize: (l) => {
      stdout.on('resize', l);
    },
  });

  applyInitialTuiCliState({
    cli,
    input,
    commandRegistry,
    commandContext,
    shellPaths: ctx.services.shellPaths,
    surface: ctx.services.surface,
    render,
    requestTrustDecision: () => trustPromptRef.requestTrustDecision(),
  });
  attachInteractiveStreamAndSignals({
    stdin,
    stdout,
    filterInput: (raw) => themeProbe.filterInput(raw),
    routeInput,
    onTerminalClosed: () => {
      void lifecycle.exitApp();
    },
    onSigint: lifecycle.sigintHandler,
    onResize: lifecycle.resizeHandler,
    onUnhandledRejection: lifecycle.unhandledRejectionHandler,
  });

  recoveryOffer.offer();
  conversation.rebuildHistory();
  render();
  setRecoveryInterval(startRecoveryAutosave({ conversation, runtime, surface: ctx.services.surface, buildSessionContinuityHints }));
}
