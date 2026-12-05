/**
 * Agent interactive telemetry/ambient sources (native work ledger, power note,
 * git/workspace status) and InputHandler + voice-capture + splash setup.
 */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { watchDaemonPowerEvents, type PowerState } from '@goodvibes/engine/platform/platform/power';
import { OwnedSelectionObservation } from '@goodvibes/engine/platform/platform/runtime/client';
import { holdOfferedRecoverySnapshot } from '@goodvibes/engine/platform/platform/runtime/operations';
import { allowTerminalWrite } from '@goodvibes/engine/terminal-shell';
import type { createConnectedHost } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-client';
import { setSplashRecoveryLine } from '@goodvibes/engine/terminal-shell/first-run';
import { GitStatusProvider, type GitHeaderInfo } from '@goodvibes/engine/terminal-shell/git-status';
import {
  attachInteractiveStreamAndSignals,
  wireCustomThemeHotReload,
} from '@goodvibes/engine/terminal-shell/interactive-wiring';
import { nativeSubmissionJournalPath } from '@goodvibes/engine/terminal-shell/native';
import type { OwnerQuestionCard } from '@goodvibes/engine/terminal-shell/question-card';
import { whenCrashSnapshotFound } from '@goodvibes/engine/terminal-shell/session-crash-recovery';
import { removeRecoveryPoint } from '@/runtime/index.ts';
import type { PreparedShellCliRuntime } from '../cli/entrypoint.ts';
import { applyInitialTuiCliState } from '../cli/tui-startup.ts';
import { GOODVIBES_AGENT_SURFACE_ROOT } from '../config/surface.ts';
import { createWorkspaceRegistrationLiveChecker } from '../config/workspace-registration.ts';
import { publishToSharedFeed } from '../core/notices.ts';
import type { VoiceCaptureIndicatorState } from '../core/voice-capture-status.ts';
import { checkConnectedHostSetup } from '../input/connected-host-setup-status.ts';
import { InputHandler } from '../input/handler.ts';
import { readInitialExecutionMode } from '../permissions/execution-mode.ts';
import { installStartupThemeProbe } from '../renderer/startup-theme-probe.ts';
import { setActiveThemeName } from '../renderer/theme.ts';
import { createAgentNativeHostSelection } from '../runtime/agent-native-host-selection.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import { onDaemonAttached } from '../runtime/daemon-attach-signal.ts';
import { createNativeWorkLedgerView } from '../runtime/native-work-ledger-host.ts';
import { createPowerNoteSource } from '../runtime/power-note-source.ts';
import type { createAutonomySurfacing } from './autonomy-surfacing.ts';
import { handleBlockingShellInput, type PendingPermissionState } from './blocking-input.ts';
import { startFirstRenderFollowups } from './first-render-followups.ts';
import { installAgentFolderTrustOnOpen, type AgentInteractiveLifecycleHandle } from './interactive-lifecycle.ts';
import type { createOwnerSubmission } from './owner-submission.ts';
import { buildAgentRecoveryApply } from './recovery-apply.ts';
import type { SessionViews } from './session-views.ts';
import { announceRecoveryOffer } from './startup-wiring.ts';
import { transcriptEscape, type TranscriptScroll } from './transcript-scroll.ts';
import { installVoiceCapture } from './voice-capture-shell.ts';

export interface AgentAmbientSources {
  readonly currentPowerChip: () => string | undefined;
  readonly getOpenedAsProject: () => boolean;
  readonly getGitInfo: () => GitHeaderInfo | undefined;
}

export function wireAgentAmbientSources(deps: {
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly automationHost: ReturnType<typeof createConnectedHost>;
  readonly render: () => void;
  readonly unsubs: Array<() => void>;
}): AgentAmbientSources {
  const { ctx, configManager, workingDir, automationHost, render, unsubs } = deps;
  const { commandContext, uiServices } = ctx;

  const nativeLedgerHost = createAgentNativeHostSelection({
    configManager,
    homeDirectory: () => ctx.services.shellPaths.homeDirectory,
    observation: new OwnedSelectionObservation(),
  });
  commandContext.nativeWorkLedger = createNativeWorkLedgerView(() => {
    const host = nativeLedgerHost.resolve();
    return 'reason' in host
      ? host
      : {
          ...host,
          workspace: workingDir,
          journalPath: nativeSubmissionJournalPath(ctx.services.shellPaths, GOODVIBES_AGENT_SURFACE_ROOT),
          readExecutionMode: () => readInitialExecutionMode(configManager),
        };
  });
  commandContext.nativeConversationIntake = commandContext.nativeWorkLedger.intake;
  unsubs.push(() => commandContext.nativeWorkLedger?.dispose());

  const powerNote = createPowerNoteSource({
    local: () => ctx.services.powerManager.getState(),
    isAdopted: () => ctx.services.memorySpineClient.active,
    fetchDaemon: async () => (await automationHost.invoke('power.status.get', {})) as unknown as PowerState,
    watchEvents: async (handlers) => {
      const host = ctx.services.resolveConnectedHost();
      return 'reason' in host ? null : await watchDaemonPowerEvents({ baseUrl: host.baseUrl, getAuthToken: () => host.token, ...handlers });
    },
    render,
  });
  let postedPowerNote: string | null = null;
  const currentPowerChip = (): string | undefined => {
    const note = powerNote.get();
    const previous = postedPowerNote;
    postedPowerNote = note?.detail ?? null;
    if (note && note.detail !== previous) publishToSharedFeed(note.detail, { restored: false, notice: { level: 'warning' } });
    return note?.chip ?? undefined;
  };

  const projectRegistration = createWorkspaceRegistrationLiveChecker(ctx.services.shellPaths, workingDir);
  const readOpenedAsProject = (): boolean => {
    const eligibility = projectRegistration();
    return eligibility.state === 'readable' && eligibility.resolution.status === 'covered';
  };
  let openedAsProject = readOpenedAsProject();
  const gitStatus = new GitStatusProvider(workingDir);
  let gitInfo: GitHeaderInfo | undefined;
  const showGit = (info: GitHeaderInfo): void => {
    gitInfo = info;
    render();
  };
  void gitStatus.getStatus().then(showGit, () => undefined);
  gitStatus.startPolling(5_000, showGit, () => ctx.services.focusTracker.isFocused());
  unsubs.push(
    () => gitStatus.stopPolling(),
    uiServices.events.turns.on('TURN_COMPLETED', () => {
      openedAsProject = readOpenedAsProject();
      void gitStatus.refresh().then(showGit, () => undefined);
    }),
    () => powerNote.stop(),
    configManager.subscribe('power.keepAwake', () => powerNote.refresh()),
    uiServices.events.turns.on('TURN_COMPLETED', () => powerNote.refresh()),
  );

  return {
    currentPowerChip,
    getOpenedAsProject: () => openedAsProject,
    getGitInfo: () => gitInfo,
  };
}

export function createAgentInteractiveInput(deps: {
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly homeDirectory: string;
  readonly transcript: TranscriptScroll;
  readonly sessionViews: SessionViews;
  readonly getViewportHeight: () => number;
  readonly getPromptContentWidth: () => number;
  readonly scroll: (delta: number) => void;
  readonly scrollToEnd: (vHeight: number) => void;
  readonly exitApp: () => void;
  readonly submitSpeech: ReturnType<typeof createOwnerSubmission>['submitSpeech'];
  readonly render: () => void;
  readonly unsubs: Array<() => void>;
}): {
  readonly input: InputHandler;
  readonly voiceCaptureStatus: () => VoiceCaptureIndicatorState | null;
} {
  const {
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
    exitApp,
    submitSpeech,
    render,
    unsubs,
  } = deps;
  const { conversation, runtime, toolRegistry, selection, commandContext, uiServices, commandRegistry, inputHistory, orchestratorRefs, systemMessageRouter } =
    ctx;
  const { processManager, providerRegistry, secretsManager, subscriptionManager } = ctx.services;

  const input = new InputHandler(
    () => render(),
    selection,
    () => transcript.top,
    getViewportHeight,
    () => conversation.history,
    scroll,
    exitApp,
    {
      providers: { benchmarkStore: ctx.services.benchmarkStore, favoritesStore: ctx.services.favoritesStore, providerRegistry },
      platform: {
        configManager: ctx.services.configManager,
        localUserAuthManager: ctx.services.localUserAuthManager,
        mcpRegistry: ctx.services.mcpRegistry,
        serviceRegistry: ctx.services.serviceRegistry,
        surfaceRegistry: ctx.services.surfaceRegistry,
        subscriptionManager,
        secretsManager,
        tokenAuditor: ctx.services.tokenAuditor,
        replayEngine: ctx.services.replayEngine,
        webhookNotifier: ctx.services.webhookNotifier,
        focusTracker: ctx.services.focusTracker,
        policyRuntimeState: ctx.services.policyRuntimeState,
        externalServices: uiServices.platform.externalServices,
      },
      shell: {
        bookmarkManager: ctx.services.bookmarkManager,
        keybindingsManager: ctx.services.keybindingsManager,
        processManager,
        profileManager: ctx.services.profileManager,
      },
      sessions: {
        sessionManager: ctx.services.sessionManager,
        sessionBroker: ctx.services.automationSessionRegister,
        sessionOrchestration: ctx.services.sessionOrchestration,
        sessionMemoryStore: ctx.services.sessionMemoryStore,
      },
      environment: { workingDirectory: workingDir, homeDirectory, shellPaths: ctx.services.shellPaths },
    },
  );
  commandContext.printBlock = (text, copy) => {
    transcript.toBottom();
    conversation.logBlock(`${text}\n\n  ${ctx.services.keybindingsManager.getComboLabel('block-copy')} copies ${copy.name}`, copy);
    render();
  };
  orchestratorRefs.getViewportHeight = getViewportHeight;
  orchestratorRefs.scrollToEnd = scrollToEnd;

  input.setCommandRegistry(commandRegistry, commandContext);
  input.setConversationManager(conversation);
  input.setContentWidth(getPromptContentWidth());
  input.filePicker.setOnUpdate(() => render());
  input.processModal.setOnRefresh(() => render());
  input.surfaceModals.onChange = () => render();
  input.sessionView = sessionViews;
  input.transcriptScroll = transcriptEscape(transcript, () => sessionViews.active, () => render());
  input.setHistory(inputHistory);

  const voiceCaptureStatus = installVoiceCapture({
    configManager,
    voiceService: ctx.services.voiceService,
    voiceProviders: ctx.services.voiceProviders,
    daemonVerbs: ctx.services.daemonVerbs,
    ensureWakeProvisioned: async () => {
      const outcome = await ctx.services.voiceSetup.wakeEnsureProvisioned();
      return { ready: outcome.ready, message: outcome.message };
    },
    shellPaths: ctx.services.shellPaths,
    sessionId: runtime.sessionId,
    unsubs,
    buffer: input,
    commandContext,
    subscribeFocusGained: (listener) => ctx.services.focusTracker.onFocusGained(listener),
    submitTurn: submitSpeech,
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
  };

  return { input, voiceCaptureStatus };
}

/**
 * Enter raw/alt terminal mode, attach theme probe + crash-recovery + input
 * routing + process signals, paint initial frame, settle folder trust, and run
 * first-render followups for Agent.
 */
export function startAgentInteractiveSession(deps: {
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  readonly cli: PreparedShellCliRuntime['cli'];
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly homeDirectory: string;
  readonly lifecycle: AgentInteractiveLifecycleHandle;
  readonly input: InputHandler;
  readonly ownerQuestionCard: OwnerQuestionCard;
  readonly autonomy: ReturnType<typeof createAutonomySurfacing>;
  readonly getPendingPermission: () => PendingPermissionState | null;
  readonly setPendingPermission: (next: PendingPermissionState | null) => void;
  readonly isHostedTurn: (turnId: string) => boolean;
  readonly onStreamSpeedUpdate: (speed: number) => void;
  readonly render: () => void;
  readonly unsubs: Array<() => void>;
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
    ownerQuestionCard,
    autonomy,
    getPendingPermission,
    setPendingPermission,
    isHostedTurn,
    onStreamSpeedUpdate,
    render,
    unsubs,
  } = deps;
  const { conversation, orchestrator, runtime, compositor, commandContext, uiServices, commandRegistry, hookDispatcher, systemMessageRouter } = ctx;
  const { providerRegistry } = ctx.services;

  let recoveryPending: string | null = null;

  lifecycle.terminalGuards.startTerminalSession({
    registerFaults: () => lifecycle.processFaults.register(),
    enableRawMode: () => stdin.setRawMode(true),
    prepareInput: () => {
      stdin.resume();
      stdin.setEncoding('utf8');
    },
    enter: () => lifecycle.paintWindow.open(),
  });

  unsubs.push(
    wireCustomThemeHotReload({
      homeDirectory,
      workingDirectory: workingDir,
      configManager,
      setActiveThemeName,
      invalidateTranscript: () => conversation.invalidateRenderedLines(),
      render,
    }),
    whenCrashSnapshotFound(conversation, ({ info }) => {
      if (recoveryPending !== info.sessionId) announceRecoveryOffer(info, systemMessageRouter, render);
      recoveryPending = info.sessionId;
      holdOfferedRecoverySnapshot(ctx.services.surface, info.sessionId);
      return 'offered';
    }),
  );

  const routeInput = (data: string): void => {
    const blocking = handleBlockingShellInput({
      data,
      pendingPermission: getPendingPermission(),
      recoveryPending,
      abortTurn: () => orchestrator.abort(),
      composerEmpty: input.prompt.length === 0,
      systemMessageRouter,
      render,
      applyRecovery: buildAgentRecoveryApply({
        surface: ctx.services.surface,
        sessionManager: ctx.services.sessionManager,
        runtime,
        conversation,
        hydrateSessionUsage: commandContext.session?.hydrateSessionUsage,
      }),
      removeRecoveryPoint: () => {
        removeRecoveryPoint(ctx.services.surface, recoveryPending ?? undefined);
      },
    });
    setPendingPermission(blocking.pendingPermission);
    recoveryPending = blocking.recoveryPending;
    if (recoveryPending === null) setSplashRecoveryLine(undefined);
    if (blocking.handled) {
      render();
      return;
    }
    if (input.prompt.length === 0 && ownerQuestionCard.handleInput(data)) return;
    input.feed(data);
  };

  const themeProbe = installStartupThemeProbe({
    configManager,
    stdout,
    writeAllowed: allowTerminalWrite,
    resetDiff: () => compositor.resetDiff(),
    render,
    invalidateTranscript: () => conversation.invalidateRenderedLines(),
    forwardInput: (b) => routeInput(b),
  });

  applyInitialTuiCliState({
    cli,
    input,
    commandRegistry,
    commandContext,
    shellPaths: ctx.services.shellPaths,
    surface: ctx.services.surface,
    render,
  });

  attachInteractiveStreamAndSignals({
    stdin,
    stdout,
    filterInput: (raw) => themeProbe.filterInput(raw),
    routeInput,
    onTerminalClosed: lifecycle.terminalClosed,
    onSigint: lifecycle.sigintHandler,
    onSigterm: lifecycle.terminalClosed,
    onSighup: lifecycle.terminalClosed,
    onResize: lifecycle.resizeHandler,
  });

  conversation.rebuildHistory();
  render();
  installAgentFolderTrustOnOpen({ ctx, configManager, workingDir, homeDirectory, input, render });
  void checkConnectedHostSetup(commandContext);
  unsubs.push(
    onDaemonAttached(() => {
      void checkConnectedHostSetup(commandContext, { force: true });
    }),
  );
  const followups = startFirstRenderFollowups({
    shellPaths: ctx.services.shellPaths,
    providerRegistry,
    commandContext,
    daemonRepair: { config: configManager, host: ctx.daemonHost },
    registersStartedWorkspace: true,
    isHostedTurn,
    autonomy,
    buildCurrentSessionSnapshot: lifecycle.buildCurrentSessionSnapshot,
    runtime,
    conversation,
    workingDir,
    homeDirectory,
    surface: ctx.services.surface,
    systemMessageRouter,
    render,
    unsubs,
    uiServicesTurns: uiServices.events.turns,
    hookDispatcher,
    onStreamSpeedUpdate,
  });
  recoveryPending = followups.recoveryPending ?? recoveryPending;
  render();
}
