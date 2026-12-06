/**
 * Per-frame Agent interactive surface rendering: header, throbber, footer,
 * layout, conversation viewport, overlays, modal layers, and inline/compositor commit.
 */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import type { HerdrSessionReporter } from '@goodvibes/engine/terminal-shell';
import { createShellLayout } from '@goodvibes/engine/terminal-shell';
import { cardAwaitsTab } from '@goodvibes/engine/terminal-shell/blocking-permission-input';
import { drawSplashAdditions } from '@goodvibes/engine/terminal-shell/first-run';
import type { GitHeaderInfo } from '@goodvibes/engine/terminal-shell/git-status';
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
import { deriveComposerState } from '../core/composer-state.ts';
import { isConversationContextAvailable, isConversationUsageAvailable } from '../core/conversation-usage.ts';
import { getSharedNotificationFeed } from '../core/notifications-feed.ts';
import {
  buildThinkingOverlay,
  mainPermissionAsk,
  type ThinkingStallClock,
  type createThrobberSource,
} from '../core/thinking-overlay.ts';
import type { VoiceCaptureIndicatorState } from '../core/voice-capture-status.ts';
import type { wireWorkTree } from '../core/work-tree-wiring.ts';
import { buildCommandArgsHint } from '../input/command-args-hint.ts';
import type { InputHandler } from '../input/handler.ts';
import { readApprovalPostureFromConfig } from '../permissions/approval-posture.ts';
import { describeExecutionModeWords } from '../permissions/execution-mode.ts';
import { PermissionPromptUI } from '../permissions/prompt.ts';
import { buildConversationViewport, centerViewportContent } from '../renderer/conversation-layout.ts';
import { applyConversationOverlays, buildConversationLayers, renderInlineConversationOverlays } from '../renderer/conversation-overlays.ts';
import { footerTargetRows } from '../renderer/footer-targets.ts';
import { withHeaderGap } from '../renderer/header-line.ts';
import { buildShellFooter } from '../renderer/shell-surface.ts';
import { setStatusMenuKey } from '../renderer/status-line.ts';
import { UIFactory } from '../renderer/ui-factory.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import type { PendingPermissionState } from './blocking-input.ts';
import { buildAgentHerdrSessionUpdate } from './herdr-session.ts';
import type { SessionViews } from './session-views.ts';
import type { createTerminalPaintWindow } from './terminal-paint-window.ts';
import { getTerminalSize } from './terminal-size.ts';
import { mainBackToBottom, type TranscriptScroll } from './transcript-scroll.ts';

export function createAgentFrameRenderer(deps: {
  readonly stdout: NodeJS.WriteStream;
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly runtimeHomeName: string | null;
  readonly paintWindow: ReturnType<typeof createTerminalPaintWindow>;
  readonly getInput: () => InputHandler;
  readonly sessionViews: SessionViews;
  readonly uiEvents: ReturnType<typeof createUiEventPublisher>;
  readonly herdrSession: HerdrSessionReporter;
  readonly transcript: TranscriptScroll;
  readonly workTreeWiring: ReturnType<typeof wireWorkTree>;
  readonly thinkingClock: ThinkingStallClock;
  readonly throbberSource: ReturnType<typeof createThrobberSource>;
  readonly modeWords: ModeWordsSource;
  readonly ownerQuestionCard: OwnerQuestionCard;
  readonly askContext: () => TerminalAskContext;
  readonly mainTurnBusy: () => boolean;
  readonly isExternalEditorOpen: () => boolean;
  readonly getStreamTokenSpeed: () => number;
  readonly getHostedToolPreview: () => string | undefined;
  readonly getPendingPermission: () => PendingPermissionState | null;
  readonly getWaitingApprovalCount: () => number;
  readonly getOpenedAsProject: () => boolean;
  readonly getGitInfo: () => GitHeaderInfo | undefined;
  readonly getPowerChip: () => string | undefined;
  readonly getVoiceCaptureStatus: () => VoiceCaptureIndicatorState | null;
  readonly getPromptContentWidth: () => number;
  readonly setActiveConversationWidth: (width: number) => void;
  readonly emitResumeToken: () => void;
  readonly inlineFrameController: InlineFrameController | null;
  readonly emitPendingInlineImages: (inInlineMode: boolean) => void;
  readonly requestSelfRender: () => void;
}): () => void {
  const {
    stdout,
    ctx,
    configManager,
    workingDir,
    runtimeHomeName,
    paintWindow,
    getInput,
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
    isExternalEditorOpen,
    getStreamTokenSpeed,
    getHostedToolPreview,
    getPendingPermission,
    getWaitingApprovalCount,
    getOpenedAsProject,
    getGitInfo,
    getPowerChip,
    getVoiceCaptureStatus,
    getPromptContentWidth,
    setActiveConversationWidth,
    emitResumeToken,
    inlineFrameController,
    emitPendingInlineImages,
    requestSelfRender,
  } = deps;
  const { conversation, orchestrator, runtime, compositor, selection, uiServices, commandRegistry, hookDispatcher } = ctx;
  const { modeManager, processManager, providerRegistry } = ctx.services;

  let lastResumeTokenSessionId = runtime.sessionId;
  let rendering = false;
  let rerenderRequested = false;
  const commitFrame = createInteractiveFrameCommitter({
    compositor,
    inlineFrameController,
    emitPendingInlineImages,
  });

  return () => {
    // Outside the window where this app owns the screen: never paint before enter or after restore.
    if (!paintWindow.isOpen() || isExternalEditorOpen()) return;
    if (rendering) {
      rerenderRequested = true;
      return;
    }
    rendering = true;
    try {
    if (runtime.sessionId !== lastResumeTokenSessionId) {
      lastResumeTokenSessionId = runtime.sessionId;
      emitResumeToken();
    }
    const input = getInput();
    const pendingPermission = getPendingPermission();
    uiEvents.observe(readUiFrame(input, sessionViews.focus.current));
    const currentFleet = ctx.services.fleetUnion.nodes();
    void herdrSession.update(
      buildAgentHerdrSessionUpdate({
        runtime,
        surface: ctx.services.surface,
        orchestrator,
        hookDispatcher,
        fleetNodes: currentFleet,
        workingDir,
        input,
        pendingPermission,
      }),
    );
    const { width, height } = getTerminalSize(stdout);

    const currentModel = providerRegistry.getCurrentModel();
    const sessionSnapshot = uiServices.readModels.session.getSnapshot();
    const agentSnapshot = uiServices.readModels.agents.getSnapshot();
    const activeAgents = agentSnapshot.active;
    const managerActiveAgents = ctx.services.agentManager.list().filter((a) => a.status === 'running' || a.status === 'pending');
    const primaryActiveAgent = activeAgents.find((agent) => agent.latestProgress?.trim()) ?? activeAgents[0];
    const activeAgentCounts = countActiveAgentsAndStalled({
      localAgents: managerActiveAgents,
      runtimeAgents: activeAgents,
      fleetNodes: currentFleet,
    });
    const runningAgentCount = Math.max(activeAgents.length, managerActiveAgents.length, activeAgentCounts.activeCount);
    const stalledAgentCount = activeAgentCounts.stalledCount;
    const oldestAgentStartedAt = (() => {
      let oldest: number | undefined;
      for (const a of managerActiveAgents) {
        if (a.startedAt > 0 && (oldest === undefined || a.startedAt < oldest)) oldest = a.startedAt;
      }
      for (const a of activeAgents) {
        if (a.spawnedAt > 0 && (oldest === undefined || a.spawnedAt < oldest)) oldest = a.spawnedAt;
      }
      return oldest;
    })();
    const liveAgentSubject =
      managerActiveAgents.find((a) => a.delegatedRun?.statusLine?.trim())?.delegatedRun?.statusLine?.trim()
      ?? managerActiveAgents.find((a) => a.progress?.trim())?.progress?.trim()
      ?? primaryActiveAgent?.latestProgress?.trim();

    const viewFrame = sessionViews.frame(width);
    const headerLines = viewFrame ? [viewFrame.header] : UIFactory.createHeader(width, currentModel.id, conversation.title || undefined);
    const chipsRow = sessionViews.chips(width);
    if (chipsRow) headerLines.push(chipsRow);
    const backToBottom = viewFrame
      ? sessionViews.scrolledBack()
        ? { escKey: sessionViews.escGoesToBottom() }
        : null
      : mainBackToBottom(transcript, {
          splash: conversation.isSplashShowing(),
          keysInInput: input.prompt.length === 0 && !input.commandMode && !conversation.workTree.focused && !input.indicatorFocused,
        });
    const thinkingDeps = {
      orchestrator,
      configManager,
      streamTokenSpeed: getStreamTokenSpeed(),
      clock: thinkingClock,
      streamToolPreview: getHostedToolPreview() ?? sessionSnapshot.streamToolPreview,
      approvalPending: mainPermissionAsk(pendingPermission) !== null,
      runningAgentCount,
      runningAgentSubject: liveAgentSubject,
      runningAgentStartedAtMs: oldestAgentStartedAt,
    };
    const throbber =
      pendingPermission !== null
        ? null
        : throbberSource.state({ ...thinkingDeps, width, pendingApproval: mainPermissionAsk(pendingPermission) });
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
    syncSharedInteractiveKeycaps(ctx.services.keybindingsManager, { setStatusMenuKey });
    const belowEditorWidgetRows = readPluginWidgetRows(ctx.pluginUiHost, 'below-editor', width, Boolean(viewFrame));
    const footerWidgetRows = readPluginWidgetRows(ctx.pluginUiHost, 'footer', width, Boolean(viewFrame));
    const gitInfo = getGitInfo();
    const footerResult = buildShellFooter({
      width,
      promptText: promptInfo.visibleLines.join('\n'),
      promptLineCount: promptInfo.visibleLines.length,
      promptCursorPos:
        promptInfo.visibleCursorLine >= 0
          ? promptInfo.visibleLines.slice(0, promptInfo.visibleCursorLine).reduce((sum: number, line: string) => sum + line.length + 1, 0)
            + promptInfo.visibleCursorCol
          : undefined,
      usage: {
        available: isConversationUsageAvailable(orchestrator.usage),
        up: orchestrator.usage.input,
        down: orchestrator.usage.output,
        cacheRead: orchestrator.usage.cacheRead,
        cacheWrite: orchestrator.usage.cacheWrite,
        costUsd: orchestrator.usage.costUsd,
      },
      showExitNotice: input.showExitNotice,
      lastCopyTime: input.lastCopyTime,
      model: runtime.model,
      pricing: providerRegistry,
      modelLabel: currentModel.displayName || currentModel.id,
      branch: getOpenedAsProject() && gitInfo && gitInfo.branch !== '?' ? gitInfo.branch : undefined,
      branchChanged: gitInfo?.dirty === true,
      modeWords: describeExecutionModeWords(configManager, () => modeWords.current()),
      modeKey: keycapLabel(ctx.services.keybindingsManager.getComboLabel('cycle-permission-mode')),
      modeFlash: getSharedModeFlash().active(),
      unreadNotices: getSharedNotificationFeed().unreadCount(),
      newestNotice: newestUnreadNoticeTitle(getSharedNotificationFeed()),
      newestNoticeLevel: highestUnreadNoticeLevel(getSharedNotificationFeed()),
      noticesKey: keycapLabel(ctx.services.keybindingsManager.getComboLabel('open-notifications')),
      view: viewFrame?.footer ?? null,
      contextWindow: providerRegistry.getKnownContextWindowForModel(currentModel),
      compactThreshold: configManager.get('behavior.autoCompactThreshold') as number,
      dangerMode: readApprovalPostureFromConfig(configManager).automaticApprovals,
      executionMode: readApprovalPostureFromConfig(configManager).mode,
      powerNote: getPowerChip(),
      homeName: runtimeHomeName,
      lastInputTokens: orchestrator.lastInputTokens,
      contextUsageAvailable: isConversationContextAvailable(orchestrator),
      commandArgsHint,
      hitlMode: modeManager.getHITLMode(),
      runningAgentCount,
      stalledAgentCount,
      agentsKey: keycapLabel(ctx.services.keybindingsManager.getComboLabel('open-agents')),
      runningProcessCount,
      indicatorFocused: input.indicatorFocused,
      promptFocused: !input.indicatorFocused && !conversation.workTree.focused && viewFrame?.footer.disabledReason === undefined,
      workTreeFocused: conversation.workTree.focused && !viewFrame,
      runningAgentProgress:
        [
          primaryActiveAgent
            ? `${primaryActiveAgent.label}: ${primaryActiveAgent.latestProgress?.trim() || primaryActiveAgent.status}`
            : undefined,
          ...formatPluginStatusParts(ctx.pluginUiHost),
        ]
          .filter(Boolean)
          .join(' · ') || undefined,
      composerMode: composerState.modeLabel,
      composerFlags: composerState.flags,
      composerPendingRisk: composerState.pendingRisk,
      voiceCapture: getVoiceCaptureStatus(),
      throbber,
      turnRunning: mainTurnBusy(),
      backToBottom,
      queuedPrompts: orchestrator.listPendingUserPrompts().map((entry) => entry.text),
      belowEditorLines: belowEditorWidgetRows,
      footerWidgetLines: footerWidgetRows,
    });
    const footerLines = footerResult.lines;

    const shellHeaderLines = viewFrame ? headerLines : withHeaderGap(headerLines, width);
    input.bodyTopRow = shellHeaderLines.length;
    const shellFooterLines = footerLines;
    input.footerTargets = footerTargetRows(shellFooterLines, height - shellFooterLines.length);
    const shellLayout = createShellLayout({
      width,
      height,
      headerHeight: shellHeaderLines.length,
      footerHeight: shellFooterLines.length,
      panelWidth: 0,
    });
    const vHeight = shellLayout.body.height;
    const conversationWidth = shellLayout.conversation.width;
    setActiveConversationWidth(conversationWidth);
    conversation.setSplashSuppressed(false);

    conversation.workTree.reduceMotion = configManager.get('display.reduceMotion') === true;
    const waitingOnDelegatedWork = throbber?.activity.kind === 'agents' || throbber?.activity.kind === 'contract';
    if (!viewFrame) {
      workTreeWiring.syncSession();
      conversation.workTree.tickLive(undefined, waitingOnDelegatedWork);
      conversation.flushHistory();
    }
    if (conversation.consumeSplashTransition()) compositor.requestFullRepaint();

    const thinkingRows = viewFrame ? [] : buildThinkingOverlay({ ...thinkingDeps, width: conversationWidth });
    let overlayRows = 0;
    overlayRows += thinkingRows.length;
    overlayRows += orchestrator.messageQueue.length * 3;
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
      requestSelfRender();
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
    if (!viewFrame) {
      const aboveEditorWidgetRows = readPluginWidgetRows(ctx.pluginUiHost, 'above-editor', conversationWidth, false);
      viewport.push(...thinkingRows, ...aboveEditorWidgetRows);
      extraInlineRows.push(...thinkingRows, ...aboveEditorWidgetRows);
    }

    (viewFrame ? [] : orchestrator.messageQueue).forEach((msg) => {
      const queuedFragment = UIFactory.createQueuedMessageFragment(conversationWidth, msg.text);
      viewport.push(...queuedFragment);
      extraInlineRows.push(...queuedFragment);
    });

    const contextWindow = providerRegistry.getKnownContextWindowForModel(currentModel) ?? 0;
    const overlayContext = { input, conversation, commandRegistry, keybindingsManager: ctx.services.keybindingsManager, contextWindow };
    viewport = applyConversationOverlays(viewport, { ...overlayContext, conversationWidth, viewportHeight: vHeight });

    const layers = withOwnerQuestionCard(
      buildConversationLayers({
        ...overlayContext,
        screenWidth: width,
        screenHeight: height,
        providerInputTokens: orchestrator.lastInputTokens,
        permission: pendingPermission
          ? PermissionPromptUI.createPromptLayer(width, height, pendingPermission, {
              awaitingTab: cardAwaitsTab(pendingPermission, input.prompt.length === 0),
              queueCount: getWaitingApprovalCount(),
              context: askContext(),
            })
          : null,
      }),
      ownerQuestionCard,
      { width, height, footerRows: shellFooterLines.length, hidden: pendingPermission !== null || Boolean(viewFrame) },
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
      suspendInline: Boolean(viewFrame),
      suppressSelectionAndSearch: Boolean(viewFrame),
      hasModalOverlay: layers.length > 0 || pendingPermission !== null,
      promptFocused: promptFocusedNow,
      promptText: input.prompt,
      cursorPos: input.cursorPos,
      promptInfo,
      composerTextStartRow: footerResult.composerTextStartRow,
      streamingActive: mainTurnBusy(),
      renderInlineOverlays: () => renderInlineConversationOverlays({ ...overlayContext, conversationWidth, viewportHeight: vHeight }),
      historyLineCount: conversation.history.getLineCount(),
      immutableHistoryLines: conversation.getImmutableHistoryLineCount(),
      readHistorySlice: (start, count) => conversation.history.getSnapshot(start, count, conversationWidth),
      selection,
      searchManager: input.searchManager,
    });
    } finally {
      rendering = false;
      if (rerenderRequested) {
        rerenderRequested = false;
        requestSelfRender();
      }
    }
  };
}
