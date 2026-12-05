/**
 * Per-frame TUI interactive surface rendering: header, throbber, footer,
 * layout, conversation viewport, overlays, modal layers, and inline/compositor commit.
 */
import { join } from 'node:path';
import { isEffectiveDangerMode, type ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { describePermissionModeInForce } from '@goodvibes/engine/platform/platform/permissions';
import { sanitizeSessionName } from '@goodvibes/engine/platform/platform/sessions';
import type { HerdrSessionReporter } from '@goodvibes/engine/terminal-shell';
import { drawSplashAdditions } from '@goodvibes/engine/terminal-shell/first-run';
import {
  createInteractiveFrameCommitter,
  formatPluginStatusParts,
  readPluginWidgetRows,
  syncSharedInteractiveKeycaps,
} from '@goodvibes/engine/terminal-shell/interactive-frame';
import type { InlineFrameController } from '@goodvibes/engine/terminal-shell/interactive-surface-helpers';
import type { TerminalAskContext } from '@goodvibes/engine/terminal-shell/permission-prompt-facts';
import { type OwnerQuestionCard, withOwnerQuestionCard } from '@goodvibes/engine/terminal-shell/question-card';
import { getSharedModeFlash, type ModeWordsSource } from '@goodvibes/engine/terminal-shell/session-permission-mode';
import { highestUnreadNoticeLevel, newestUnreadNoticeTitle } from '@goodvibes/engine/terminal-shell/shell-footer';
import { readShellFrameFacts, readUiFrame, type createUiEventPublisher } from '@goodvibes/engine/terminal-shell/shell-frame-facts';
import { keycapLabel } from '@goodvibes/engine/terminal-shell/status-line';
import { countActiveAgentsAndStalled } from '@goodvibes/engine/terminal-shell/work-tree-sources';
import type { stringToLine } from '@goodvibes/engine/terminal-shell/string-to-line';
import { evaluateSessionMaintenance } from '@/runtime/index.ts';
import type { ActivityAnimation } from '../core/activity-animation.ts';
import { resolveActiveModelDisplay } from '../core/active-model-identity.ts';
import { deriveComposerState } from '../core/composer-state.ts';
import { isConversationContextAvailable, isConversationUsageAvailable } from '../core/conversation-usage.ts';
import type { PowerChipSource } from '../core/power-chip-source.ts';
import { keepAwakeHolding } from '../core/power-status.ts';
import { oldestRunningTool, type StreamMetrics } from '../core/stream-metrics.ts';
import type { VoiceCaptureIndicatorState } from '../core/voice-capture-status.ts';
import type { wireWorkTree } from '../core/work-tree-wiring.ts';
import { buildCommandArgsHint } from '../input/command-args-hint.ts';
import { setConfigModalLeaderLabel } from '../input/config-modal-keys.ts';
import type { InputHandler } from '../input/handler.ts';
import { PermissionPromptUI } from '../permissions/prompt.ts';
import { resolveContextStatusHint } from '../renderer/context-status-hint.ts';
import { buildConversationViewport, centerViewportContent } from '../renderer/conversation-layout.ts';
import { applyConversationOverlays, buildConversationLayers, renderInlineConversationOverlays } from '../renderer/conversation-overlays.ts';
import { footerTargetRows } from '../renderer/footer-targets.ts';
import { withHeaderGap } from '../renderer/header-line.ts';
import { createShellLayout } from '../renderer/layout-engine.ts';
import { summarizeRunningAgents } from '../renderer/process-summary.ts';
import { buildShellFooter, promptCursorOffset } from '../renderer/shell-surface.ts';
import { setStatusMenuKey } from '../renderer/status-line.ts';
import { resolveThrobberActivity } from '../renderer/throbber.ts';
import { UIFactory } from '../renderer/ui-factory.ts';
import { SPINNER_FRAMES } from '../renderer/ui-primitives.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import type { createMemoryProvenanceUi } from '../runtime/interaction-seams.ts';
import type { wireSessionAmbience } from '../runtime/session-ambience-wiring.ts';
import { footerFleetCost } from '../views/fleet-read-model.ts';
import { getSharedNotificationFeed } from '../views/notifications-feed.ts';
import type { PendingPermissionState } from './blocking-input.ts';
import { actionHint, setShellActionKeyLabels, type ShellActionOffers } from './retry-affordance.ts';
import type { SessionViews } from './session-views.ts';
import type { TranscriptScroll } from './transcript-scroll.ts';

/** The throbber's mark when motion is reduced (display.reduceMotion). */
const STILL_SPINNER = '●';

export function createTuiFrameRenderer(deps: {
  readonly stdout: NodeJS.WriteStream;
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly input: InputHandler;
  readonly views: SessionViews;
  readonly uiEvents: ReturnType<typeof createUiEventPublisher>;
  readonly herdrSession: HerdrSessionReporter;
  readonly fleetNodes: () => ReturnType<BootstrapContext['services']['processRegistry']['query']>['nodes'];
  readonly transcript: TranscriptScroll;
  readonly workTreeWiring: ReturnType<typeof wireWorkTree>;
  readonly streamMetrics: StreamMetrics;
  readonly activityAnimation: ActivityAnimation;
  readonly modeWords: ModeWordsSource;
  readonly powerChipSource: PowerChipSource;
  readonly memoryProvenanceUi: ReturnType<typeof createMemoryProvenanceUi>;
  readonly scriptableStatusline: ReturnType<typeof wireSessionAmbience>['scriptableStatusline'];
  readonly actionOffers: ShellActionOffers;
  readonly ownerQuestionCard: OwnerQuestionCard;
  readonly askContext: () => TerminalAskContext;
  readonly isExternalDaemon: () => boolean;
  readonly getPromptContentWidth: () => number;
  readonly getPendingPermission: () => PendingPermissionState | null;
  readonly getApprovalQueueSize: () => number;
  readonly getSubmissionStatus: () => string | null;
  readonly getVoiceCaptureStatus: () => VoiceCaptureIndicatorState | null;
  readonly setActiveConversationWidth: (width: number) => void;
  readonly setLastHeaderModel: (model: string) => void;
  readonly emitResumeToken: () => void;
  readonly inlineFrameController: InlineFrameController | null;
  readonly emitPendingInlineImages: (inInlineMode: boolean) => void;
  readonly render: () => void;
}): () => void {
  const {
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
    getPendingPermission,
    getApprovalQueueSize,
    getSubmissionStatus,
    getVoiceCaptureStatus,
    setActiveConversationWidth,
    setLastHeaderModel,
    emitResumeToken,
    inlineFrameController,
    emitPendingInlineImages,
    render,
  } = deps;
  const { conversation, orchestrator, runtime, compositor, selection, uiServices, commandRegistry, hookDispatcher, lastGitInfoRef, trustPromptRef } =
    ctx;
  const { approvalBroker, agentManager, processManager, providerRegistry } = ctx.services;

  let compactingSinceMs: number | undefined;
  let lastResumeTokenSessionId = runtime.sessionId;
  const commitFrame = createInteractiveFrameCommitter({
    compositor,
    inlineFrameController,
    emitPendingInlineImages,
  });

  return () => {
    if (runtime.sessionId !== lastResumeTokenSessionId) {
      lastResumeTokenSessionId = runtime.sessionId;
      emitResumeToken();
    }
    uiEvents.observe(readUiFrame(input, views.focus.current));
    const width = stdout.columns || 80;
    const height = stdout.rows || 24;
    const pendingPermission = getPendingPermission();
    const currentFleet = fleetNodes();

    // Cache the current model for consistent values across the entire render frame
    const currentModel = providerRegistry.getCurrentModel();
    const knownContextWindow = providerRegistry.getKnownContextWindowForModel(currentModel);
    const contextWindow = knownContextWindow ?? 0;
    const sessionSnapshot = uiServices.readModels.session.getSnapshot();
    const agentSnapshot = uiServices.readModels.agents.getSnapshot();

    const activeModel = resolveActiveModelDisplay({
      serving: currentModel,
      configuredRegistryKey: configManager.get('provider.model') as string,
      configuredLabel: runtime.model,
      configuredProvider: runtime.provider,
      // The engine's failover in force for this turn, so the header and footer name the model that answers.
      failover: orchestrator.turnFailoverInForce(),
    });
    setLastHeaderModel(activeModel.headerModel);
    const viewFrame = views.frame(width); // an agent or process open full screen, or null in main
    const headerLines = viewFrame
      ? [viewFrame.header]
      : UIFactory.createHeader(
          width,
          activeModel.headerModel,
          conversation.title || undefined,
          lastGitInfoRef.value,
          undefined,
          activeModel.divergenceNote,
          isExternalDaemon() ? 'daemon connected' : 'this computer',
        );
    const chipsRow = views.chips(width);
    if (chipsRow) headerLines.push(chipsRow);
    // Scrolled away from the live bottom: the back-to-bottom pill, with the esc keycap only while the next Esc goes there.
    const promptEmpty = input.prompt.length === 0 && !input.commandMode;
    const backToBottom = viewFrame
      ? views.scrolledBack()
        ? { escKey: views.escGoesToBottom() }
        : null
      : transcript.scrolledBack && !conversation.isSplashShowing()
        ? { escKey: promptEmpty && !conversation.workTree.focused && !input.indicatorFocused }
        : null;
    const managerAgents = agentManager.list().filter((a) => a.status === 'running' || a.status === 'pending');
    const runtimeAgents = agentSnapshot.active;
    void herdrSession.update({
      sessionId: runtime.sessionId,
      sessionPath: join(ctx.services.surface.sessionsDir, `${sanitizeSessionName(runtime.sessionId)}.jsonl`),
      busy:
        orchestrator.isBusy
        || hookDispatcher.activeInvocationCount > 0
        || currentFleet.some(
          (node) =>
            node.kind === 'agent'
            && node.sessionRef?.sessionId === runtime.sessionId
            && ['thinking', 'executing-tool', 'streaming', 'stalled', 'retrying', 'queued'].includes(node.state),
        ),
      waitingForOwner:
        pendingPermission !== null
        || input.waitingForOwner
        || currentFleet.some(
          (node) => node.kind === 'agent' && node.sessionRef?.sessionId === runtime.sessionId && node.state === 'awaiting-approval',
        ),
      resumeArgv: ['goodvibes', '--working-dir', workingDir, '--resume', runtime.sessionId],
    });
    // This program runs no contracts: its running agents include local wrappers + live daemon child agents.
    const runningAgentSummary = summarizeRunningAgents(managerAgents, runtimeAgents, []);
    const activeAgentCounts = countActiveAgentsAndStalled({
      localAgents: managerAgents,
      runtimeAgents,
      fleetNodes: currentFleet,
    });
    const runningAgentCount = Math.max(runningAgentSummary.count, activeAgentCounts.activeCount);
    const stalledAgentCount = activeAgentCounts.stalledCount;
    const oldestAgentStartedAt = (() => {
      let oldest: number | undefined;
      for (const a of managerAgents) {
        if (a.startedAt > 0 && (oldest === undefined || a.startedAt < oldest)) oldest = a.startedAt;
      }
      for (const a of runtimeAgents) {
        if (a.spawnedAt > 0 && (oldest === undefined || a.spawnedAt < oldest)) oldest = a.spawnedAt;
      }
      return oldest;
    })();
    const liveAgentSubject =
      managerAgents.find((a) => a.delegatedRun?.statusLine?.trim())?.delegatedRun?.statusLine?.trim()
      ?? runningAgentSummary.progress;
    const { runningProcessCount, promptInfo, commandArgsHint } = readShellFrameFacts(
      processManager,
      input,
      getPromptContentWidth,
      (prompt) => buildCommandArgsHint(prompt, commandRegistry),
    );
    const composerState = deriveComposerState({
      text: input.prompt,
      commandMode: input.commandMode,
      pendingApproval: pendingPermission !== null,
      hasAttachments: input.getImageAttachments().size > 0,
      turnState: sessionSnapshot.turnState,
    });
    const contextStatusHint = resolveContextStatusHint({
      evaluate: (args) =>
        evaluateSessionMaintenance({ configManager, ...args, sessionMemoryCount: ctx.services.sessionMemoryStore.list().length }),
      currentTokens: orchestrator.lastInputTokens,
      contextWindow,
    });
    // Main's turn, contracts and agents share the activity row above the input.
    const compacting = ctx.services.contextAccountingHolder.getSource()?.getCompactionState().isCompacting === true;
    if (compacting && compactingSinceMs === undefined) compactingSinceMs = Date.now();
    else if (!compacting) compactingSinceMs = undefined;
    const throbberNow = Date.now();
    const runningTool = oldestRunningTool(streamMetrics);
    // An ask brokered for a background agent carries an attribution; only main's own ask is main's activity.
    const mainApproval = pendingPermission && pendingPermission.attribution === undefined ? pendingPermission : null;
    const turnActive = orchestrator.isThinking || orchestrator.isTurnInFlight;
    const throbberActivity = resolveThrobberActivity({
      turnActive,
      modelActive: streamMetrics.modelActive,
      completionActivity: orchestrator.completionActivity,
      runningAgentCount,
      runningAgentSubject: liveAgentSubject,
      runningAgentStartedAtMs: oldestAgentStartedAt,
      compacting,
      compactingSinceMs,
      pendingApproval: mainApproval ? { name: mainApproval.tool, args: mainApproval.args } : null,
      ownerChoice: trustPromptRef.awaitingOwner === true ? 'Choose a trust level for this workspace' : null,
      activeTool:
        runningTool !== undefined
          ? {
              name: runningTool.name,
              args: streamMetrics.toolArgsByCallId.get(runningTool.callId),
              startedAtMs: runningTool.startedAtMs,
              alsoRunning: streamMetrics.runningTools.size - 1,
            }
          : null,
      modelPhrase: UIFactory.busyPhrase(
        orchestrator.thinkingFrame,
        orchestrator.streamingOutputTokens,
        UIFactory.computeRenderStallInfo(streamMetrics, throbberNow),
        mainApproval !== null,
      ),
      turnStartMs: streamMetrics.startTime,
      ttftMs: streamMetrics.ttftMs,
      tokenSpeed: (configManager.get('display.showTokenSpeed') as boolean) ? streamMetrics.tokenSpeed : undefined,
      now: throbberNow,
    });
    // display.reduceMotion: the spinner is one still mark and its colour does not sweep; the elapsed time still counts.
    const reduceMotion = configManager.get('display.reduceMotion') === true;
    const waitingOnDelegatedWork = throbberActivity?.kind === 'agents' || throbberActivity?.kind === 'contract';
    activityAnimation.setActive(throbberActivity !== null && !orchestrator.isThinking, reduceMotion, waitingOnDelegatedWork);
    conversation.workTree.reduceMotion = reduceMotion;
    const activityFrame = reduceMotion ? 0 : orchestrator.isThinking ? orchestrator.thinkingFrame : activityAnimation.frame;
    // Suppress the redundant throbber row when the centered approval modal is already open on screen.
    const throbber =
      throbberActivity && pendingPermission === null
        ? { spinner: reduceMotion ? STILL_SPINNER : SPINNER_FRAMES[activityFrame % SPINNER_FRAMES.length]!, frame: activityFrame, activity: throbberActivity }
        : null;
    syncSharedInteractiveKeycaps(ctx.services.keybindingsManager, {
      setStatusMenuKey,
      setConfigModalLeaderLabel,
      setShellActionKeyLabels,
    });
    const belowEditorWidgetRows = readPluginWidgetRows(ctx.pluginUiHost, 'below-editor', width, Boolean(viewFrame));
    const footerWidgetRows = readPluginWidgetRows(ctx.pluginUiHost, 'footer', width, Boolean(viewFrame));
    const footerResult = buildShellFooter({
      width,
      promptText: promptInfo.visibleLines.join('\n'),
      promptLineCount: promptInfo.visibleLines.length,
      promptCursorPos: promptCursorOffset(promptInfo),
      usage: {
        available: isConversationUsageAvailable(orchestrator.usage),
        up: orchestrator.usage.input,
        down: orchestrator.usage.output,
        cacheRead: orchestrator.usage.cacheRead,
        cacheWrite: orchestrator.usage.cacheWrite,
        // The cost as spent, each response at its own model's price: a model switch does not reprice it.
        costUsd: orchestrator.usage.costUsd,
        fleetCostUsd: footerFleetCost(fleetNodes, runningAgentCount > 0),
      },
      showExitNotice: input.showExitNotice,
      lastCopyTime: input.lastCopyTime,
      model: activeModel.footerModel, // prices the cost
      pricing: providerRegistry,
      // The model's display name; while serving differs from the selection, the serving id (the header says why).
      modelLabel: activeModel.diverged ? activeModel.headerModel : currentModel.displayName || activeModel.headerModel,
      view: viewFrame?.footer ?? null,
      // '?' is the git read's "no repository here (or no answer yet)": no branch segment.
      branch: lastGitInfoRef.value && lastGitInfoRef.value.branch !== '?' ? lastGitInfoRef.value.branch : undefined,
      branchChanged: lastGitInfoRef.value?.dirty === true,
      modeWords: modeWords.current(),
      modeKey: keycapLabel(ctx.services.keybindingsManager.getComboLabel('cycle-permission-mode')),
      modeFlash: getSharedModeFlash().active(),
      unreadNotices: getSharedNotificationFeed().unreadCount(),
      newestNotice: newestUnreadNoticeTitle(getSharedNotificationFeed()),
      newestNoticeLevel: highestUnreadNoticeLevel(getSharedNotificationFeed()),
      noticesKey: keycapLabel(ctx.services.keybindingsManager.getComboLabel('open-notifications')),
      contextWindow: knownContextWindow,
      contextStatusHint,
      submissionStatus: getSubmissionStatus(),
      retryHint: actionHint(actionOffers),
      scriptableStatusLine: [scriptableStatusline.current(), ...formatPluginStatusParts(ctx.pluginUiHost)].filter(Boolean).join(' · ') || undefined,
      // behavior.autoCompactThreshold is stored as a percent integer (e.g. 80); the bar expects a fraction [0..1].
      compactThreshold: Math.min(1, Math.max(0, (configManager.get('behavior.autoCompactThreshold') as number) / 100)),
      dangerMode: isEffectiveDangerMode(configManager),
      lastInputTokens: orchestrator.lastInputTokens,
      contextUsageAvailable: isConversationContextAvailable(orchestrator),
      commandArgsHint,
      runningAgentCount,
      stalledAgentCount,
      agentsKey: keycapLabel(ctx.services.keybindingsManager.getComboLabel('open-agents')),
      runningProcessCount,
      // Always-visible "sleep disabled" chip, topology-aware: the DAEMON's state in adopted-external mode, the in-process manager otherwise (power-chip-source.ts).
      powerKeepAwake: keepAwakeHolding(powerChipSource.get()),
      // Composer must not read as focused while the process indicator owns keyboard focus.
      promptFocused: !input.indicatorFocused && !conversation.workTree.focused && viewFrame?.footer.disabledReason === undefined,
      workTreeFocused: conversation.workTree.focused && !viewFrame,
      indicatorFocused: input.indicatorFocused,
      runningAgentProgress: runningAgentSummary.progress,
      composerFlags: composerState.flags,
      composerPendingRisk: composerState.pendingRisk,
      // The mode in force: jev-decides shows as ask-me while no decision model works (decision-model-readiness.ts).
      permissionMode: describePermissionModeInForce(configManager).mode,
      voiceCapture: getVoiceCaptureStatus(),
      throbber,
      turnRunning: turnActive,
      backToBottom,
      queuedPrompts: orchestrator.listPendingUserPrompts().map((entry) => entry.text),
      belowEditorLines: belowEditorWidgetRows,
      footerWidgetLines: footerWidgetRows,
    });
    const footerLines = footerResult.lines;

    const onboardingOwnsScreen = input.onboardingWizard.active;
    // The main screen keeps one empty row under the header; a view's body starts with its own.
    const shellHeaderLines = onboardingOwnsScreen ? [] : viewFrame ? headerLines : withHeaderGap(headerLines, width);
    input.bodyTopRow = shellHeaderLines.length; // mouse rows map to transcript rows from here
    const shellFooterLines = onboardingOwnsScreen ? [] : footerLines;
    input.footerTargets = footerTargetRows(shellFooterLines, height - shellFooterLines.length); // clickable usage rows open Usage
    const shellLayout = createShellLayout({
      width,
      height,
      headerHeight: shellHeaderLines.length,
      footerHeight: shellFooterLines.length,
    });
    const vHeight = shellLayout.body.height;
    const conversationWidth = shellLayout.conversation.width;
    setActiveConversationWidth(conversationWidth);

    // Flush pending renders after updating the width provider and splash posture
    // so the transcript and splash rebuild against the current shell layout.
    if (!viewFrame) {
      workTreeWiring.syncSession(); // a recovered or resumed session's folds come back with it
      conversation.workTree.tickLive(undefined, waitingOnDelegatedWork); // animate only the visible transcript
      conversation.flushHistory();
    }
    if (conversation.consumeSplashTransition()) compositor.requestFullRepaint(); // splash → transcript: repaint the whole viewport once

    let overlayRows = 0;
    overlayRows += orchestrator.messageQueue.length * 3; // queued messages
    if (input.searchManager.active || input.historySearch.active) {
      overlayRows += 1;
    }

    const conversationViewport = viewFrame
      ? null
      : buildConversationViewport({
          conversation,
          width: conversationWidth,
          viewportHeight: vHeight,
          scrollTop: transcript.top,
          scrollLocked: transcript.locked,
          overlayRows,
        });
    if (
      conversationViewport
      && transcript.settle(conversationViewport.nextScrollTop, conversationViewport.maxScroll)
      && backToBottom
      && !viewFrame
    ) {
      render();
    }
    const scrollTop = transcript.top;
    let viewport = viewFrame
      ? viewFrame.body(vHeight)
      : conversation.isSplashShowing()
        ? drawSplashAdditions(
            centerViewportContent(conversationViewport!.viewport, conversationViewport!.effectiveHeight, conversationWidth),
            conversationViewport!.effectiveHeight,
            conversationWidth,
            { modeKey: keycapLabel(ctx.services.keybindingsManager.getComboLabel('cycle-permission-mode')) },
          )
        : conversationViewport!.viewport;

    const extraInlineRows: ReturnType<typeof stringToLine>[] = [];
    if (orchestrator.isThinking && !viewFrame) {
      const partialToolPreview = (configManager.get('display.showToolPreview') as boolean) ? sessionSnapshot.streamToolPreview : undefined;
      if (partialToolPreview) {
        const previewRow = UIFactory.createToolPreviewRow(conversationWidth, partialToolPreview);
        viewport.push(previewRow);
        extraInlineRows.push(previewRow);
      }
    }

    if (!viewFrame) {
      const aboveEditorWidgetRows = readPluginWidgetRows(ctx.pluginUiHost, 'above-editor', conversationWidth, false);
      const queuedRows = UIFactory.createQueuedMessageList(conversationWidth, orchestrator.listQueuedMessages());
      const provenanceRows = memoryProvenanceUi.renderChip(conversationWidth, configManager);
      viewport.push(...queuedRows, ...provenanceRows, ...aboveEditorWidgetRows);
      extraInlineRows.push(...queuedRows, ...provenanceRows, ...aboveEditorWidgetRows);
    }

    const overlayContext = { input, conversation, commandRegistry, keybindingsManager: ctx.services.keybindingsManager, contextWindow };
    viewport = applyConversationOverlays(viewport, { ...overlayContext, conversationWidth, viewportHeight: vHeight });

    const layers = withOwnerQuestionCard(
      buildConversationLayers({
        ...overlayContext,
        providerInputTokens: orchestrator.lastInputTokens,
        screenWidth: width,
        screenHeight: height,
        permission: pendingPermission
          ? PermissionPromptUI.renderPromptModal(
              width,
              height,
              pendingPermission,
              pendingPermission,
              approvalBroker,
              input.prompt.length === 0,
              askContext(),
              getApprovalQueueSize(),
            )
          : null,
      }),
      ownerQuestionCard,
      { width, height, footerRows: shellFooterLines.length, hidden: pendingPermission !== null || Boolean(viewFrame) || onboardingOwnsScreen },
    );
    input.surfacePointer.layers = layers;
    const promptFocusedNow = !input.indicatorFocused && !conversation.workTree.focused && viewFrame?.footer.disabledReason === undefined;

    commitFrame({
      width,
      height,
      conversationWidth,
      scrollTop,
      shellHeaderLines,
      viewport,
      shellFooterLines,
      extraInlineRows,
      layers,
      suspendInline: onboardingOwnsScreen || Boolean(viewFrame),
      suppressSelectionAndSearch: onboardingOwnsScreen || Boolean(viewFrame),
      hasModalOverlay: layers.length > 0 || onboardingOwnsScreen || pendingPermission !== null,
      promptFocused: promptFocusedNow,
      promptText: input.prompt,
      cursorPos: input.cursorPos,
      promptInfo,
      composerTextStartRow: footerResult.composerTextStartRow,
      streamingActive: turnActive,
      renderInlineOverlays: () => renderInlineConversationOverlays({ ...overlayContext, conversationWidth, viewportHeight: vHeight }),
      historyLineCount: conversation.history.getLineCount(),
      immutableHistoryLines: conversation.getImmutableHistoryLineCount(),
      readHistorySlice: (start, count) => conversation.history.getSnapshot(start, count, conversationWidth),
      selection,
      searchManager: input.searchManager,
    });
  };
}
