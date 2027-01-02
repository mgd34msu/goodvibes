import { StringDecoder } from 'node:string_decoder';
import {
  chatOfCard,
  DeviceRemovedError,
  heldLevelText,
  isUnknownMethod,
  limitedLine,
  listedChats,
  loadConnections,
  loadDecisionModel,
  nameOfProgram,
  ofThisChat,
  providersWithoutList,
  whyNotDone,
  whyNotLoaded,
  type ClientRuntimeState,
  type LevelPicked,
} from '@goodvibes/client-runtime';
import {
  AUTONOMY_LEVELS,
  autonomyLevelToPermissionMode,
  begunMention,
  DRIVER_IDS,
  HISTORY_AS_TEXT,
  isHistoryTokens,
  isSignInLink,
  isSwitchOn,
  parseAutonomyLevel,
  PERMISSION_MODE_MEANINGS,
  mayCall,
  modelFromNowhere,
  modelSettingKey,
  PERMISSION_MODES,
  permissionModeToAutonomyLevel,
  OWN_AGENT_SWITCHES,
  PROGRAM_SWITCHES,
  REASONING_CHOICES,
  SANDBOX_FOR_COMMANDS,
  SCHEDULES_AND_WATCHERS,
  SPEECH_LANGUAGE_SETTING,
  speechLanguage,
  speechLanguageChoices,
  speechLanguageName,
  type ApprovalRecord,
  type AttachmentRecord,
  type AutonomyLevel,
  type DriverId,
  type EventEnvelope,
  type KeyHold,
  type KeyPlace,
  type PermissionMode,
  type ProgramModels,
  type ProgramRef,
  type ProviderAccess,
  type ProviderSetting,
  firstChars,
  unrefTimer,
} from '@goodvibes/contracts';
import { ASSISTANT_NAME } from '@goodvibes/contracts/assistant-calls';
import { isSwitchedOn } from '@goodvibes/contracts/module-start-failures';
import { USAGE_SWITCHES } from '@goodvibes/contracts/usage';
import { keepLogOffScreen } from '@goodvibes/redaction';
import { launchDetachedCommand, shortenCrashFile } from '@goodvibes/sandbox';
import { followBegunCommits } from '../pending-commits.ts';
import type { RemovalByHost } from '../cli-hosts.ts';
import {
  CORE_SLASH_COMMANDS,
  isVimQuitShortcut,
  PARAMETERIZED_SLASH_COMMANDS,
  type ResourceInspectorModalKind,
  type WorkspaceModalKind,
  type WorkspaceModalOptions,
} from '../commands.ts';
import { hasCommand, hasMenuRow, hasSetting, NOT_OVER_SSH, opensHere, whyNoScreen } from '../restricted-connection.ts';
import {
  isBesidePluginPrompt,
  parsePluginPromptAnswer,
  pluginPromptAgain,
  takeQuestionLine,
} from '../plugin-ui-events.ts';
import {
  effortItems,
  loadPrograms,
  AGENT_MODELS_ENTRY,
  AUTOMATIC_MODEL_ENTRY,
  BACKUP_MODELS_ENTRY,
  DIFFICULTY_MODELS_ENTRY,
  NEW_MODEL_ENTRY,
  newChatsBeginWith,
  OPTIONS_ITEM,
  pickedProgramModel,
  pickModelOptions,
  programModelItems,
  programOf,
  programTitle,
  REFRESH_ITEM,
  programOfNewChats,
  setModelOfNewChats,
  setSessionEffort,
  setSessionModel,
  SIGN_IN_ITEM,
} from '../program-models.ts';
import { agentModelName, readAgentModels } from '@goodvibes/client-runtime/agent-list';
import { readBackupModels } from '@goodvibes/client-runtime/backup-models';
import { Closing } from '../shutdown-sequence.ts';
import { COPIED_HOME_ABOUT, COPIED_HOME_ENTRY } from '../cloned-install.ts';
import { withMentionedFiles } from '../file-mentions.ts';
import { promptsToPick, TypedHistory } from '../prompt-history.ts';
import { rememberUnanswered, SendingStoppedError, sendMessage, stopSending, type MessageHooks } from '../send-message.ts';
import { folderOfSessionHere } from '../session-folder.ts';
import { usagePeriodOf } from '../usage-text.ts';
import type { CommandView } from '../shell-command-runner.ts';
import { answerSoon, failureText } from '../command-failure-text.ts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { lineAnswersCard, sendCardAnswer } from './approval-answer.ts';
import { approvalDetailLines, approvalKeysText, changeRowInColour } from './approval-details.ts';
import {
  draftOfSent, FILES_NOT_KEPT, foldDraft, openExternalEditor, PASTE_FLOOD_WINDOW_MS, PASTE_INACTIVITY_TIMEOUT_MS, type ComposerDraft,
} from './composer.ts';
import { backupModelEntries } from './backup-models-screen.ts';
import type { TerminalEvent } from './compositor.ts';
import { doByItself } from './screen-auto-refresh.ts';
import { refreshChannels } from './channel-screen.ts';
import { followHooks } from './hook-screen.ts';
import { followList } from './list-live-updates.ts';
import { refreshSchedules } from './schedule-screen.ts';
import { refreshContracts, showContracts } from './contract-change.ts';
import { loadConversationTotal } from './conversation-total.ts';
import { DATES_ENTRY } from './date-reminders.ts';
import { DECISION_MODEL_ENTRY, decisionModelEntry, refreshDecisionModel } from './decision-model-screen.ts';
import { refreshCanAnswer } from './model-guide.ts';
import type { EnteredLine, LineKind } from './input-line-queue.ts';
import { chatScreens, endLeftSearch, firstRow, followSessions, searchMessages, sessionEntries, type SessionsModal } from './session-list.ts';
import { createFrameScheduler, isStreamingOnlyStateDelta, type RenderPriority } from './frame-scheduler.ts';
import { hasChanges, readFolderInGit } from './git-changes.ts';
import { showVersions, versionEntries } from './goodvibes-update.ts';
import { openImportScreen } from './import-screen.ts';
import { NEW_MCP_FORM } from './mcp-form.ts';
import {
  loadResourceInspector,
  openChangesModal,
  openHostsWorkspaceModal,
} from './modal-key-handlers.ts';
import { refreshChanges } from './modal-keys/changes-inspectors.ts';
import { enterSwitchedHost, followHosts } from './modal-keys/hosts.ts';
import { keepMcpModalUpToDate, readMcpServers, reconcileProviderSelection, refreshMcpServers } from './modal-keys/loaders.ts';
import { loadSetupModels } from './modal-keys/settings-modules.ts';
import {
  openPanelsWorkspaceModal,
  openPluginsWorkspaceModal,
  refreshPluginCommandsLive,
} from './modal-keys/plugins-panels.ts';
import { openConnection, refreshConnections } from './connections.ts';
import { reloadList, searchMemories } from './modal-keys/inspector-items.ts';
import { mustFillAgain, whatStays } from './reconnect-refresh.ts';
import {
  filterProviderModalEntries,
  newConnectionEntry,
  placeModels,
  type CompactionHistoryEntry,
  type DriverModalEntry,
  type ExposureEntry,
  type ModelCatalogEntry,
  type ModuleModalEntry,
  type NeverRunEntry,
  type OnboardingField,
  type OnboardingTopic,
  type PermissionRuleEntry,
  type PermissionsTab,
  type ProviderFilterTab,
  type ProviderModalEntry,
  type SettingsModalEntry,
  type SubscriptionAuthKind,
} from './modals.ts';
import { answered, doneNotice, failedNotice, failure } from './modals/notice.ts';
import type { DecisionModelState } from './modals/settings.ts';
import { indexInNewItems, type PickerItem } from './palette.ts';
import {
  classifyLuminance,
  probeTerminalPalette,
  sweepPaletteReplies,
  type OscReplyEvent,
} from './palette-probe.ts';
import { followPinnedModels, readPinnedModels, showModels } from './pinned-models.ts';
import { noteProgramAccounts, openProgramAccounts, refreshProgramAccounts } from './program-accounts.ts';
import { openPurchases } from './purchase-screen.ts';
import { openSshScreen } from './ssh-screen.ts';
import { noteDriverStatuses, showProgramSetups } from './program-setups.ts';
import { knownProgramAccounts, showProgramAccounts } from './program-sign-in.ts';
import { openProviderForm } from './provider-form.ts';
import { renderTuiFrame } from './render-frame.ts';
import { leaveSecretField } from './secret-prompt-handler.ts';
import { copyEnded, copyToClipboard, followCopy, formatCopyReceipt } from './selection-clipboard.ts';
import { followModuleSwitches, isModuleSwitchOn, moduleBehind, NO_SIGN_IN_PROVIDER, SIGN_IN_PROVIDERS, SIGN_IN_SETTING, signInProviderIn, YOLO_QUESTION } from './settings-toggles.ts';
import { askSignColumns, SAMPLE_COLUMNS, SAMPLE_ROW, SignColumnAnswers } from './sign-columns.ts';
import { handleDaemonEvent, handleTerminalEvent } from './terminal-events.ts';
import { getAllTuiThemes, type TuiThemePalette } from './themes.ts';
import { loadContextSize } from './context-size.ts';
import { LEVEL_ROW, LEVEL_SETTING, showThinkingLevel, thinkingLevel } from './thinking-level.ts';
import {
  appendTextToTranscript,
  forgetDeletedSessions,
  isTreeRunning,
  keepAllUnsent,
  keepDraft,
  keepSessionView,
  noteEntered,
  noteUnsent,
  noteUnsentNow,
  restoreSessionView,
  setReplyDetails,
  showEndedCommand,
  showNote,
  showRunningCommand,
  dropArrivedDrafts,
  dropSentPrompt,
  showSentPrompt,
  type SentPrompt,
  takeBackEntered,
  updateSentPrompt,
  createInitialTuiState,
  drawsAtOnce,
  extractTranscriptActionBlocks,
  getActiveSession,
  getCurrentAutonomyLevel,
  getGeneralAutonomyLevel,
  getTuiTheme,
  gitOfChat,
  hasOwnLevel,
  hydrateSessionFolds,
  hydrateSessionTranscript,
  cardBeingDenied,
  isAnswering,
  isSessionScopedWorkspaceModal,
  isTurnRunning,
  mapRpcModelToEntry,
  modelListsOf,
  noteAsked,
  putCardAway,
  shownCard,
  openQuestionCard,
  pluginQuestions,
  readSafeSavedBookmarkFile,
  rebuildTranscriptLines,
  redrawStreamedReply,
  resetMidStreamBuffers,
  sanitizeTranscriptAnsi,
  sessionFolder,
  showLateTexts,
  showPluginQuestion,
  stopActiveSession,
  transcriptTrees,
  type ActiveWorkspaceModal,
  type FullScreenTuiController,
  type FullScreenTuiDeps,
  type RpcModelCatalogResponse,
  type TuiSessionActions,
} from './tui-state.ts';
import { openSearchedRow } from './collapsed-row-search.ts';
import { UnmarkedPastes } from './paste-detection.ts';
import { loadContextUse } from './context-usage.ts';
import { sayBelowChat } from './status-notice.ts';
import { openBoardScreen } from './board-screen.ts';
import { goToAssistant, openAssistantScreen, pauseAssistant } from './assistant-screen.ts';
import { openCalendarScreen } from './calendar-screen.ts';
import { openHandoverScreen } from './chat-handover-screen.ts';
import { openAboutYouScreen } from './about-you-screen.ts';
import { openProfileScreen } from './profile-screen.ts';
import { openCheckInScreen } from './check-in-screen.ts';
import { openCopiedHomeScreen } from './cloned-install-screen.ts';
import { openDatesScreen } from './dates-screen.ts';
import { lookForFiles } from './file-search.ts';
import { openFleetScreen, watchShownAgents } from './fleet-screen.ts';
import { openForgeScreen } from './forge-screen.ts';
import { openHomeScreen } from './home-screen.ts';
import { openJiraScreen } from './jira-screen.ts';
import { openLinearScreen } from './linear-screen.ts';
import { openLinkedScreen } from './linked-screen.ts';
import { openProjectsScreen } from './projects-screen.ts';
import { openMachineScreen } from './machine-screen.ts';
import { openMailScreen, refreshMails } from './mail-screen.ts';
import { openDiagnosticsScreen } from './diagnostics-screen.ts';
import { openMeasurementScreen } from './measurement-screen.ts';
import { openOutboxScreen } from './outbox-screen.ts';
import { forgetAway, tellPages } from './pages.ts';
import { openProposalScreen } from './proposal-screen.ts';
import { openQueueScreen } from './queue-screen.ts';
import { openTriggerScreen } from './trigger-screen.ts';
import { openWatchedChecks } from './ci-watch-screen.ts';
import { openRemoteScreen } from './remote-screen.ts';
import { openRoomScreen } from './room-screen.ts';
import { openSavedLinksScreen } from './saved-links-screen.ts';
import { openKeysScreen } from './keys-screen.ts';
import { openSpeechScreen } from './speech-screen.ts';
import { openCloudflareScreen } from './cloudflare-screen.ts';
import { openTailscaleScreen } from './tailscale-screen.ts';
import { askAgainForAgents, loadWantedOutputs } from './tool-outputs.ts';
import { followUsageMachines, openUsageScreen, refreshUsage } from './usage-screen.ts';
import { invalidateTreeProse } from './turn-tree.ts';

export type { FullScreenTuiController, FullScreenTuiDeps, WorkspaceModalKind };
export { readSafeSavedBookmarkFile, sanitizeTranscriptAnsi };

const AUTOMATIC_LANGUAGE = 'Automatic';

/** The service of a host that doesn't know a call this app makes. */
const OLDER_SERVICE = 'An older GoodVibes runs on this host. Update it to have this.';

/** Copying more rows than this takes a moment, and says so. */
const LONG_COPY_ROWS = 2_000;

/** How often what a running command writes is drawn at most. */
const COMMAND_REFRESH_MS = 100;

/** Run the full-screen double-buffered 2D Cell-grid TUI compositor on an interactive TTY. */
export async function runFullScreenTuiSession(deps: FullScreenTuiDeps): Promise<void> {
  const tui = createInitialTuiState(deps);
  const syncRender = drawsAtOnce(deps);
  let againTimer: ReturnType<typeof setTimeout> | undefined;
  const frameScheduler = createFrameScheduler(() => {
    renderTuiFrame(tui);
    loadWantedOutputs(tui, renderNow);
    loadContextUse(tui, renderNow);
    lookForFiles(tui, actions);
    openSearchedRow(tui, renderNow);
    loadConversationTotal(tui, renderNow);
    watchShownAgents(tui);
    endLeftSearch(tui);
    syncSpinner();
    noteUnsent(tui);
    // Keys that were pressed meanwhile come first.
    clearTimeout(againTimer);
    if (tui.drawsAgainIn !== undefined) againTimer = setTimeout(renderNow, Math.ceil(tui.drawsAgainIn));
  }, { syncRender, ...deps.frameSchedulerOptions });
  const scheduleRender = (priority: RenderPriority = 'immediate'): void => frameScheduler.scheduleRender(priority);
  // What the user does is drawn at once. What the service sends often comes many at a time, and only the last of the
  // frames drawn for it would be seen, so those share one.
  const renderNow = (): void => scheduleRender(frameScheduler.isBatching() ? 'immediate' : 'frame');

  // Re-render markdown blocks whenever async `web-tree-sitter` WASM finishes parsing!
  // A session opened with many pieces of code finishes them one by one, so those that come together are drawn together.
  let recolorTimer: ReturnType<typeof setTimeout> | undefined;
  const recolor = (): void => {
    recolorTimer = undefined;
    rebuildTranscriptLines(tui);
    invalidateTreeProse(transcriptTrees(tui));
    renderNow();
  };
  const stopHighlighterEvents = tui.syntaxHighlighter.onReady(() => {
    if (syncRender) recolor();
    else recolorTimer ??= setTimeout(recolor, 30);
  });
  const unsubSyntax = (): void => {
    stopHighlighterEvents();
    clearTimeout(recolorTimer);
  };

  /** What is beside Changes in the settings. */
  const changesValue = (): string => (hasChanges(gitOfChat(tui)) ? 'not committed' : 'Open');
  /** The folder Git was asked about last, and how often it was asked. Only the last answer counts. */
  let gitFolder: string | undefined;
  let gitQuestion = 0;
  const refreshGit = (): void => {
    const question = gitQuestion += 1;
    gitFolder = sessionFolder(tui);
    if (tui.deps.sshActive || getActiveSession(tui).machine) return;
    const { hostGen } = tui;
    void readFolderInGit((method, params) => tui.client.call(method, params), gitFolder).then((git) => {
      if (tui.closed || tui.hostGen !== hostGen || gitQuestion !== question) return;
      tui.git = git;
      const { activeWorkspaceModal: open } = tui;
      if (open?.kind === 'settings') open.entries = open.entries.map((entry) => (entry.id === 'open:changes' ? { ...entry, value: changesValue() } : entry));
      renderNow();
    });
  };

  let stopFollowingCommits = (): void => {};
  /** For the commits on this computer whose app was closed before they ended. */
  const followCommits = (): void => {
    stopFollowingCommits();
    if (tui.deps.sshActive) return;
    stopFollowingCommits = followBegunCommits(tui.dataDir, tui.client, (note, isError) => {
      if (tui.closed) return;
      showNote(tui, note, isError);
      refreshGit();
      renderNow();
    });
  };

  /** Use the saved choice of what replies show, unless the command line made it. */
  const loadReplyDetails = (): void => {
    const hostGen = tui.hostGen;
    const read = async (key: string): Promise<boolean | undefined> => {
      const res = await tui.client.call<{ value?: unknown }>('settings.get', { key }).catch(() => null);
      return typeof res?.value === 'boolean' ? res.value : undefined;
    };
    void Promise.all([read('display.showThinking'), read('display.showUsage')]).then(([thinking, usage]) => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      setReplyDetails(tui, deps.verbose ? tui.showThinking : thinking ?? tui.showThinking, deps.quiet ? tui.showUsage : usage ?? tui.showUsage);
      renderNow();
    });
  };

  const refreshPluginCommands = (): Promise<void> => refreshPluginCommandsLive(tui, renderNow);

  /** The level the service was asked about last, and how often it was asked. Only the last answer counts. */
  let levelAskedAbout: AutonomyLevel | undefined;
  let levelQuestion = 0;
  const refreshAutonomyFallback = (): void => {
    const question = levelQuestion += 1;
    const level = levelAskedAbout = getCurrentAutonomyLevel(tui);
    const { hostGen } = tui;
    void tui.client.call<DecisionModelState>('autonomy.get', { sessionId: tui.activeSessionId })
      .then((res) => {
        if (tui.closed || tui.hostGen !== hostGen || levelQuestion !== question) return;
        tui.decisionModel = { ...res, level };
        renderNow();
      })
      .catch(() => {});
  };

  const setTransientStatus = (msg: string, ms?: number): void => sayBelowChat(tui, renderNow, msg, ms);

  let waitingInterval: ReturnType<typeof setInterval> | undefined;
  const syncSpinner = (): void => {
    const yoloModalAnimating =
      (tui.activeWorkspaceModal?.kind === 'autonomy' && tui.activeWorkspaceModal.selectedIndex === AUTONOMY_LEVELS.indexOf('yolo'))
      || (tui.activeWorkspaceModal?.kind === 'settings' && getGeneralAutonomyLevel(tui) === 'yolo');
    // An agent can go on working after the turn that started it.
    const running = isTurnRunning(tui) || transcriptTrees(tui).some(isTreeRunning) || yoloModalAnimating;
    if (running && !tui.spinnerInterval && !tui.closed) {
      tui.spinnerInterval = setInterval(() => {
        tui.compositor.tickSpinner();
        scheduleRender('frame');
      }, 100);
      unrefTimer(tui.spinnerInterval);
    } else if (!running && tui.spinnerInterval) {
      clearInterval(tui.spinnerInterval);
      tui.spinnerInterval = null;
    }
    // The line about what takes long counts the seconds
    const isCounting = tui.client.getState().waitingCalls !== undefined || tui.typedCommands.has(tui.activeSessionId);
    if (!isCounting || running || tui.closed) {
      clearInterval(waitingInterval);
      waitingInterval = undefined;
    } else if (!waitingInterval) {
      waitingInterval = setInterval(() => scheduleRender('frame'), 1_000);
      unrefTimer(waitingInterval);
    }
  };

  let subscriptionAuthSeq = 0;
  let activeResyncSeq = 0;

  const cancelActiveOAuthIfAny = (cancelRemote = true): void => {
    subscriptionAuthSeq += 1;
    stopSubscriptionPoll();
    if (tui.activeWorkspaceModal?.kind === 'providers' && tui.activeWorkspaceModal.mode === 'oauth-pending' && tui.activeWorkspaceModal.oauthInfo?.flowId) {
      const flowId = tui.activeWorkspaceModal.oauthInfo.flowId;
      tui.activeWorkspaceModal.oauthInfo = undefined;
      tui.activeWorkspaceModal.codeDraft = '';
      if (cancelRemote) {
        void tui.client.call('auth.subscription.cancel', { flowId }).catch(() => {});
      }
    }
  };

  const openModalPicker = (opts: {
    readonly title: string;
    readonly items: readonly PickerItem[];
    /** The same items with more to search in, once that is read. */
    readonly later?: Promise<readonly PickerItem[]> | undefined;
    readonly placeholder?: string | undefined;
    readonly selectedIndex?: number | undefined;
  }): Promise<PickerItem | null> => {
    if (tui.closed) return Promise.resolve(null);
    tui.keybindings.cancelLeader();
    tui.modalGen += 1;
    cancelActiveOAuthIfAny();
    tui.activeWorkspaceModal = null;
    if (tui.modalResolve) {
      const prev = tui.modalResolve;
      tui.modalResolve = null;
      prev(null);
    }
    return new Promise<PickerItem | null>((resolve) => {
      tui.modal = {
        kind: 'picker',
        title: opts.title,
        placeholder: opts.placeholder,
        query: '',
        items: opts.items,
        selectedIndex: opts.selectedIndex ?? 0,
      };
      tui.modalResolve = resolve;
      renderNow();
      const opened = tui.modalGen;
      void opts.later?.then((items) => showNewItems(opened, items));
    });
  };

  /** Puts items that were read again into the picker, if it is still open. */
  const showNewItems = (opened: number, items: readonly PickerItem[]): void => {
    if (tui.closed || tui.modalGen !== opened || tui.modal?.kind !== 'picker') return;
    tui.modal = { ...tui.modal, items, selectedIndex: indexInNewItems(tui.modal.items, tui.modal.query, tui.modal.selectedIndex, items) };
    renderNow();
  };

  const modelOfNewChats = async (driverId: DriverId): Promise<string | undefined> => {
    const { value } = await tui.client.call<{ value?: unknown }>('settings.get', { key: modelSettingKey(driverId) }).catch(() => ({ value: undefined }));
    return typeof value === 'string' && value !== '' ? value : undefined;
  };

  /** Offers the models an outside program lists: the last list at once, then the one it gives now. */
  const pickProgramModel = async (program: ProgramRef, isForNew: boolean, forceRefresh = false): Promise<void> => {
    const hostGen = tui.hostGen;
    const session = isForNew ? { id: '', driverId: program.driverId, model: await modelOfNewChats(program.driverId) } : getActiveSession(tui);
    if (tui.closed || tui.hostGen !== hostGen) return;
    let list: ProgramModels | undefined;
    const { rights } = tui.client.getState();
    const itemsNow = (isAsking: boolean, loadError?: string): PickerItem[] =>
      programModelItems(program, session, list, isAsking, rights, loadError).filter(({ id }) => !isForNew || id !== OPTIONS_ITEM);
    const picking = openModalPicker({
      title: isForNew ? `${programTitle(program)}: the model for new chats and agents` : `${programTitle(program)}: models of your account`,
      items: itemsNow(true),
      placeholder: 'Search the models',
    });
    const opened = tui.modalGen;
    const show = (isAsking: boolean, loadError?: string): void => showNewItems(opened, itemsNow(isAsking, loadError));
    loadPrograms(tui.client, program, (next, isAsking) => {
      list = next;
      show(isAsking);
    }, forceRefresh).catch((err: unknown) => show(false, err instanceof Error ? err.message : String(err)));
    const picked = await picking;
    if (!picked || tui.closed || tui.hostGen !== hostGen) return;
    if (picked.id === REFRESH_ITEM) return pickProgramModel(program, isForNew, true);
    if (picked.id === SIGN_IN_ITEM) {
      await openWorkspaceModal('providers', { initialQuery: program.acpAgentId ?? program.driverId });
      return;
    }
    if (picked.id === OPTIONS_ITEM) {
      await pickModelOptions({
        client: tui.client,
        session,
        autonomyLevel: getCurrentAutonomyLevel(tui),
        pick: async (title, items, selectedIndex) => {
          if (tui.closed || tui.hostGen !== hostGen) return null;
          const option = await openModalPicker({ title, items, selectedIndex, placeholder: 'Type to search' });
          return tui.closed || tui.hostGen !== hostGen ? null : option;
        },
        say: setTransientStatus,
      });
      return;
    }
    const choice = pickedProgramModel(picked);
    if (!choice) return;
    try {
      if (isForNew) {
        await setModelOfNewChats(tui.client, program.driverId, choice.modelId);
        setTransientStatus(newChatsBeginWith(choice.modelId ?? `the model ${programTitle(program)} chooses itself`));
        return;
      }
      const notice = await setSessionModel(tui.client, session, choice.modelId);
      const changed = choice.modelId ? `"${choice.modelId}" answers from now on` : `${programTitle(program)} takes the model it chooses itself`;
      setTransientStatus(notice ? `${changed}. ${notice}` : changed);
    } catch (err) {
      setTransientStatus(whyNotDone('The model stays as it was', err));
    }
  };

  const pickEffort = async (): Promise<void> => {
    const session = getActiveSession(tui);
    const hostGen = tui.hostGen;
    const items = await effortItems(tui.client, session).catch((err: unknown) => {
      setTransientStatus(err instanceof Error ? err.message : String(err));
      return undefined;
    });
    if (!items || tui.closed || tui.hostGen !== hostGen) return;
    if (items.length === 0) {
      setTransientStatus('This model has no thinking levels to choose from');
      return;
    }
    const picked = await openModalPicker({ title: 'Reasoning Effort', items });
    if (!picked || tui.closed || tui.hostGen !== hostGen) return;
    try {
      await setSessionEffort(tui.client, session, picked.id);
      setTransientStatus(`Reasoning effort: ${picked.id || picked.label}`);
    } catch (err) {
      setTransientStatus(whyNotDone('The reasoning effort stays as it was', err));
    }
  };

  const pickSpeechLanguage = async (): Promise<void> => {
    const hostGen = tui.hostGen;
    const stored = await tui.client.call<{ value?: unknown }>('settings.get', { key: SPEECH_LANGUAGE_SETTING }).catch(() => null);
    if (tui.closed || tui.hostGen !== hostGen) return;
    // Without an answer none is marked as the chosen one.
    const chosen = stored ? speechLanguage(stored.value) ?? '' : undefined;
    const items: PickerItem[] = [{ tag: '', name: AUTOMATIC_LANGUAGE }, ...speechLanguageChoices()].map(({ tag, name }) => ({
      id: tag,
      label: tag === chosen ? `${name} ✓` : name,
      category: 'Language',
    }));
    const picked = await openModalPicker({
      title: 'Language You Speak',
      items,
      placeholder: 'Search the languages',
      selectedIndex: Math.max(0, items.findIndex(({ id }) => id === chosen)),
    });
    if (!picked || tui.closed || tui.hostGen !== hostGen) return;
    try {
      await tui.client.call('settings.set', { key: SPEECH_LANGUAGE_SETTING, value: picked.id });
      setTransientStatus(`Language you speak: ${picked.id ? speechLanguageName(picked.id) : AUTOMATIC_LANGUAGE}`);
    } catch (err) {
      setTransientStatus(whyNotDone('The language stays as it was', err));
    }
  };

  const openShortcutsModal = (): void => {
    if (tui.closed) return;
    tui.keybindings.cancelLeader();
    tui.modalGen += 1;
    cancelActiveOAuthIfAny();
    tui.activeWorkspaceModal = null;
    if (tui.modalResolve) {
      const prev = tui.modalResolve;
      tui.modalResolve = null;
      prev(null);
    }
    tui.modal = {
      kind: 'shortcuts',
      title: 'Keys',
      query: '',
      items: [],
      selectedIndex: 0,
    };
    renderNow();
  };

  const openApprovalDetailModal = (approval: ApprovalRecord): void => {
    if (tui.closed) return;
    const isOfOther = approval.id === tui.openedCardId;
    tui.keybindings.cancelLeader();
    tui.modalGen += 1;
    cancelActiveOAuthIfAny();
    tui.activeWorkspaceModal = null;
    if (tui.modalResolve) {
      const prev = tui.modalResolve;
      tui.modalResolve = null;
      prev(null);
    }
    tui.modal = {
      kind: 'surface',
      title: 'What You Are Asked',
      query: '',
      items: [],
      selectedIndex: 0,
      approvalId: approval.id,
      bodyLines: [
        ...approvalDetailLines(approval, changeRowInColour(getTuiTheme(tui)), isOfOther ? chatOfCard(approval, tui.client.getState().sessions) : undefined),
        '',
        approval.questions?.length ? 'Esc or Enter goes back to the question.' : `${approvalKeysText(approval, isOfOther)}. Esc or Enter goes back.`,
      ],
    };
    renderNow();
  };

  const stopSubscriptionPoll = (): void => {
    if (tui.subscriptionPollTimer) {
      clearInterval(tui.subscriptionPollTimer);
      tui.subscriptionPollTimer = null;
    }
  };

  const closeModal = (picked: PickerItem | null): void => {
    tui.keybindings.cancelLeader();
    tui.modalGen += 1;
    tui.pendingYoloConfirmUntil = 0;
    cancelActiveOAuthIfAny();
    const resolver = tui.modalResolve;
    tui.activeWorkspaceModal = null;
    tui.modal = null;
    tui.modalResolve = null;
    tui.pasteGuard.timestamps = [];
    tui.pasteGuard.suspended = false;
    tui.pasteGuard.hintShown = false;
    tui.approvalPasteGuard.timestamps = [];
    tui.approvalPasteGuard.suspended = false;
    tui.approvalPasteGuard.hintShown = false;
    syncSpinner();
    renderNow();
    resolver?.(picked);
  };

  /** The one that the window shows as chosen. */
  const chosenIn = (wm: Extract<ActiveWorkspaceModal, { kind: 'model' }>): string | undefined => (wm.isForNew ? wm.modelOfNew : getActiveSession(tui).model);

  const buildFallbackModelsFromProviders = async (curModel: string | undefined): Promise<ModelCatalogEntry[]> => {
    const cat = await tui.client.call<{
      providers: Array<{ id: string; displayName?: string; name?: string; configured: boolean; localOnly?: boolean; defaultModels?: string[] }>;
    }>('providers.list', {}).catch(() => ({ providers: [] }));
    const models: ModelCatalogEntry[] = [];
    for (const p of cat.providers) {
      for (const m of p.defaultModels ?? []) {
        models.push({
          id: m,
          provider: p.id,
          family: m.split(/[-/]/)[0] ?? p.id,
          pricingTier:
            p.id === 'openai-codex' || p.id === 'github-copilot' || p.id === 'qwen-token-plan' || p.id === 'xiaomi-token-plan' || p.id === 'zai-coding' || p.id === 'kimi-code' || p.id === 'opencode-go'
              ? 'subscription'
              : p.localOnly || p.id === 'ollama' || p.id === 'lm-studio' || p.id === 'lmstudio' || p.id === 'llama-cpp' || p.id === 'sglang' || p.id === 'vllm'
                ? 'free'
                : 'paid',
          source: 'builtin',
          available: p.configured,
          ...(m === curModel ? { isCurrent: true } : {}),
        });
      }
    }
    return models;
  };

  const triggerModelWorkspaceRefresh = (
    wm: Extract<ActiveWorkspaceModal, { kind: 'model' }>,
    force: boolean,
  ): void => {
    const { rights } = tui.client.getState();
    if (rights && !mayCall(rights, 'models.refresh')) {
      wm.statusNotice = failedNotice(limitedLine(rights));
      renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    const ticket = ++tui.modelCatalogLoadSeq;
    wm.loadTicket = ticket;
    wm.refreshing = true;
    wm.statusNotice = force ? '⟳ Asking the providers for their models…' : undefined;
    renderNow();
    void tui.client.call<RpcModelCatalogResponse>('models.refresh', { force })
      .then((res) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
        const curModel = chosenIn(wm);
        if (res && Array.isArray(res.models) && res.models.length > 0) {
          showModels(wm, { models: res.models.map((m) => mapRpcModelToEntry(m, curModel)) });
          wm.lists = modelListsOf(res);
          if (force) {
            const asked = res.refreshedProviders ?? 0;
            const isCatalogNew = res.modelsDevStatus === 'fetched' || res.modelsDevStatus === 'not-modified';
            const from = [asked > 0 ? `${asked} provider${asked === 1 ? '' : 's'}` : '', isCatalogNew ? 'models.dev' : ''].filter(Boolean);
            const count = `${res.models.length.toLocaleString()} models`;
            const without = providersWithoutList(res).map((id) => wm.providerNames[id] ?? id);
            wm.statusNotice = from.length === 0
              ? failedNotice(`${count}, but no list could be read again`)
              : doneNotice(`${count}, read again from ${from.join(' and ')}${without.length > 0 ? `. No list came from ${without.join(', ')}` : ''}`);
          }
          return;
        }
        if (force) wm.statusNotice = failedNotice('No provider gave its models.');
      })
      .catch((err: unknown) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
        const isEmpty = wm.models.every((m) => m.isUnlisted);
        if (force || isEmpty) wm.statusNotice = failure(whyNotLoaded(err), `The models could not be ${isEmpty ? 'loaded' : 'refreshed'}`);
      })
      .finally(() => {
        if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
        wm.refreshing = false;
        renderNow();
      });
  };

  /** Why the providers could not be loaded the last time. */
  let providersProblem: string | undefined;

  const loadProvidersForModal: TuiSessionActions['loadProvidersForModal'] = async (list) => {
    const [listed, catRes, connections] = await Promise.all([
      answered('The providers', tui.client.call<{
        providers: Array<{
          id: string;
          displayName?: string;
          name?: string;
          protocol?: string;
          defaultBaseUrl?: string;
          apiKeyEnv?: string;
          altApiKeyEnv?: string;
          configured: boolean;
          hold?: KeyHold;
          settings?: readonly ProviderSetting[];
          access?: ProviderAccess;
          keyPlace?: KeyPlace;
          localOnly?: boolean;
          isConnection?: boolean;
          defaultModels?: readonly string[];
        }>;
      }>('providers.list', { waitForPlugins: false })),
      tui.client.call<RpcModelCatalogResponse>('models.catalog', { waitForPlugins: false }).catch(() => null),
      // A host of an older version has none, and through the relay they are not told.
      loadConnections((method, params) => tui.client.call(method, params)).catch(() => undefined),
    ]);
    const counts = new Map<string, number>();
    for (const m of (Array.isArray(catRes?.models) ? catRes.models : [])) {
      const k = m.provider.toLowerCase();
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const hasConnections = Array.isArray(connections?.connections);
    const own: ProviderModalEntry[] = !connections || !hasConnections ? [] : [
      ...(tui.client.getState().rights ? [] : [newConnectionEntry(connections.problem)]),
      ...connections.connections.map((connection) => ({
        id: connection.id,
        displayName: connection.name,
        connection,
        configured: connection.problem === undefined && connection.key !== 'missing' && connection.hold?.why !== 'not-given',
        defaultModels: connection.models,
        modelCount: counts.get(connection.id.toLowerCase()) ?? 0,
      })),
    ];
    const entries: ProviderModalEntry[] = (listed.answer?.providers ?? []).filter((p) => !hasConnections || !p.isConnection).map((p) => {
      const subKind: SubscriptionAuthKind | undefined =
        p.id === 'openai-codex'
          ? 'openai-codex'
          : p.id === 'github-copilot'
            ? 'github-copilot'
            : undefined;
      const defaultModels = p.defaultModels ?? [];
      return {
        id: p.id,
        displayName: p.displayName ?? p.name ?? p.id,
        ...(p.protocol ? { protocol: p.protocol } : {}),
        ...(p.defaultBaseUrl ? { defaultBaseUrl: p.defaultBaseUrl } : {}),
        ...(p.apiKeyEnv ? { apiKeyEnv: p.apiKeyEnv } : {}),
        ...(p.altApiKeyEnv ? { altApiKeyEnv: p.altApiKeyEnv } : {}),
        configured: p.configured,
        hold: p.hold,
        settings: p.settings,
        access: p.access,
        keyPlace: p.keyPlace,
        ...(p.localOnly ? { localOnly: true } : {}),
        ...(subKind ? { subscriptionProvider: subKind } : {}),
        defaultModels,
        modelCount: counts.get(p.id.toLowerCase()) ?? defaultModels.length,
      };
    });
    providersProblem = listed.problem;
    const shown = tui.activeWorkspaceModal;
    const screen = list ?? (shown?.kind === 'providers' ? shown : undefined);
    if (screen) {
      screen.problem = listed.problem;
      // What is there stays when it can't be read again.
      if (listed.problem) return screen.providers;
      if (screen === shown) showProgramAccounts(tui, actions, screen);
    }
    return [...own, ...entries, ...knownProgramAccounts(tui)];
  };

  /** An open list of models or providers follows the plugins that come up, change and go, and the lists of the providers. */
  const refreshOpenModelList = async (): Promise<void> => {
    const { hostGen, activeWorkspaceModal: wm } = tui;
    if (wm?.kind !== 'model' && wm?.kind !== 'providers') return;
    const ticket = wm.loadTicket;
    const isPast = (): boolean => tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket;
    if (wm.kind === 'model') {
      const res = await tui.client.call<RpcModelCatalogResponse>('models.catalog', { waitForPlugins: false }).catch(() => null);
      if (isPast() || !res?.models?.length) return;
      const curModel = chosenIn(wm);
      showModels(wm, { models: res.models.map((m) => mapRpcModelToEntry(m, curModel)) });
      wm.lists = modelListsOf(res);
    } else {
      const providers = await loadProvidersForModal();
      if (isPast()) return;
      const selected = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
      wm.providers = providers;
      reconcileProviderSelection(wm, selected);
    }
    renderNow();
  };

  const openUrlInBrowserBestEffort = (url: string | undefined): void => {
    if (!url || process.env['GOODVIBES_TEST_ISOLATED'] === '1') return;
    if (!isSignInLink(url)) return;
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    try {
      launchDetachedCommand([opener, url], { cwd: tui.cwd });
    } catch {
      // Best-effort browser open; URL is always shown in modal and copyable with Ctrl+Y
    }
  };

  const startSubscriptionAuthFlow = (
    wm: Extract<ActiveWorkspaceModal, { kind: 'providers' }>,
    subProvider: SubscriptionAuthKind,
  ): void => {
    const hostGen = tui.hostGen;
    cancelActiveOAuthIfAny();
    const authSeq = ++subscriptionAuthSeq;
    wm.mode = 'browse';
    wm.oauthInfo = undefined;
    wm.statusNotice = `Starting ${subProvider} sign-in…`;
    wm.codeDraft = '';
    renderNow();
    void tui.client.call<{
      flowId: string;
      provider: SubscriptionAuthKind;
      kind: 'pkce' | 'device-code';
      status: string;
      authorizationUrl?: string;
      verificationUri?: string;
      userCode?: string;
      localCallbackListening?: boolean;
      intervalSec?: number;
      expiresInSec?: number;
      message?: string;
    }>('auth.subscription.start', {
      provider: subProvider,
      ...(tui.deps.sshActive || tui.client.getActiveRoute()?.kind !== 'loopback' ? { remote: true } : {}),
    })
      .then((started) => {
        if (tui.hostGen !== hostGen) return;
        if (
          tui.closed
          || tui.activeWorkspaceModal !== wm
          || authSeq !== subscriptionAuthSeq
          || wm.mode !== 'browse'
        ) {
          void tui.client.call('auth.subscription.cancel', { flowId: started.flowId }).catch(() => {});
          return;
        }
        stopSubscriptionPoll();
        tui.modalGen += 1;
        wm.mode = 'oauth-pending';
        wm.oauthInfo = {
          flowId: started.flowId,
          provider: started.provider,
          kind: started.kind,
          authorizationUrl: started.authorizationUrl,
          verificationUri: started.verificationUri,
          userCode: started.userCode,
          localCallbackListening: started.localCallbackListening,
          expiresInSec: started.expiresInSec,
          message: started.message,
        };
        wm.statusNotice = undefined;
        openUrlInBrowserBestEffort(started.authorizationUrl ?? started.verificationUri);
        renderNow();

        const pollMs = started.kind === 'device-code' ? Math.max(3_000, (started.intervalSec ?? 5) * 1000) : 1_500;
        let pollBusy = false;
        const clearThisTimer = (): void => {
          clearInterval(timer);
          if (tui.subscriptionPollTimer === timer) {
            tui.subscriptionPollTimer = null;
          }
        };
        const timer = setInterval(() => {
          if (
            tui.closed
            || tui.hostGen !== hostGen
            || authSeq !== subscriptionAuthSeq
            || tui.activeWorkspaceModal !== wm
            || wm.mode !== 'oauth-pending'
            || wm.oauthInfo?.flowId !== started.flowId
          ) {
            clearThisTimer();
            return;
          }
          if (pollBusy) return;
          pollBusy = true;
          void tui.client.call<{
            status: 'pending' | 'authorized' | 'error' | 'expired' | 'cancelled';
            message?: string;
          }>('auth.subscription.status', { flowId: started.flowId })
            .then(async (st) => {
              if (
                tui.closed
                || tui.hostGen !== hostGen
                || authSeq !== subscriptionAuthSeq
                || tui.activeWorkspaceModal !== wm
                || wm.mode !== 'oauth-pending'
                || wm.oauthInfo?.flowId !== started.flowId
              ) {
                clearThisTimer();
                return;
              }
              if (st.status === 'authorized') {
                clearThisTimer();
                wm.mode = 'browse';
                wm.oauthInfo = undefined;
                wm.codeDraft = '';
                const ticket = ++tui.modelCatalogLoadSeq;
                wm.loadTicket = ticket;
                const refreshed = await loadProvidersForModal(wm);
                // The list may be behind the page of one of its providers meanwhile.
                if (tui.closed || tui.hostGen !== hostGen || wm.loadTicket !== ticket) return;
                const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
                wm.providers = refreshed;
                wm.refreshing = false;
                reconcileProviderSelection(wm, currentFocusedId);
                if (authSeq === subscriptionAuthSeq) wm.statusNotice = doneNotice(st.message ?? `Signed in to ${subProvider}`);
                renderNow();
              } else if (st.status === 'error' || st.status === 'expired' || st.status === 'cancelled') {
                clearThisTimer();
                wm.mode = 'browse';
                wm.oauthInfo = undefined;
                wm.codeDraft = '';
                const text = st.message
                  ?? (st.status === 'cancelled' ? 'The sign-in was cancelled' : st.status === 'expired' ? 'The sign-in took too long. Begin it again' : 'You could not be signed in');
                wm.statusNotice = st.status === 'cancelled' ? text : failedNotice(text);
                renderNow();
              }
            })
            .catch(() => {})
            .finally(() => { pollBusy = false; });
        }, pollMs);
        tui.subscriptionPollTimer = timer;
        unrefTimer(timer);
      })
      .catch((err) => {
        if (
          tui.closed
          || tui.hostGen !== hostGen
          || authSeq !== subscriptionAuthSeq
          || tui.activeWorkspaceModal !== wm
          || wm.mode !== 'browse'
        ) {
          return;
        }
        wm.statusNotice = isUnknownMethod(err) ? failedNotice(OLDER_SERVICE) : failure(err, 'The sign-in did not begin');
        renderNow();
      });
  };

  /** Asks for what a screen shows, and keeps why one of the answers is missing: by its setting or its row. */
  const reader = () => {
    const notRead = new Map<string, string>();
    const ask = <T>(row: string, asked: Promise<T>): Promise<T | undefined> => asked.catch((err: unknown) => {
      notRead.set(row, `${whyNotDone('This could not be loaded', whyNotLoaded(err)).replace(/[.\s]+$/, '')}.`);
      return undefined;
    });
    return {
      notRead,
      ask,
      stored: (key: string) => ask(key, tui.client.call<{ value?: unknown }>('settings.get', { key })),
    };
  };

  /** The lists that are read again on every change, and when the connection is back. */
  const FOLLOWED_LISTS: ReadonlySet<ResourceInspectorModalKind> = new Set(['channels', 'schedules', 'work']);
  let opened: {
    readonly screen: ActiveWorkspaceModal;
    readonly kind: WorkspaceModalKind;
    readonly opts: WorkspaceModalOptions | undefined;
    /** There was no connection to fill it with. */
    readonly isUnfilled: boolean;
  } | undefined;
  const isAway = (): boolean => tui.client.getState().connection !== 'connected';

  /** For a window with the program of the chat, which shows how each one stands. */
  const findPrograms = (): void => {
    if (!tui.deps.sshActive) void tui.client.openDrivers().catch(() => {});
  };

  /** `before` is the same screen as it is open now. It stays until there is something to show in its place. */
  const openWorkspaceModal = async (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions, before?: ActiveWorkspaceModal): Promise<void> => {
    const wasAway = isAway();
    const building = buildWorkspaceModal(kind, opts, before);
    const { modalGen } = tui;
    await building;
    if (tui.closed || tui.modalGen !== modalGen) return;
    const screen = tui.activeWorkspaceModal;
    opened = screen ? { screen, kind, opts, isUnfilled: wasAway || isAway() } : undefined;
    if (wasAway && !isAway()) await fillOpenScreen();
  };

  /** Reads what the open screen shows again, now that the connection is back. The other screens do that themselves. */
  const fillOpenScreen = async (): Promise<void> => {
    const screen = tui.activeWorkspaceModal;
    if (screen?.kind === 'changes') {
      void refreshChanges(tui, { renderNow }, screen);
      return;
    }
    if (screen?.kind === 'inspector') {
      if (FOLLOWED_LISTS.has(screen.resourceKind)) return;
      if (await reloadList(tui, screen, () => !tui.closed && tui.activeWorkspaceModal === screen)) renderNow();
      return;
    }
    if (!screen || opened?.screen !== screen || !mustFillAgain(screen, opened.isUnfilled)) return;
    const { kind, opts } = opened;
    await openWorkspaceModal(kind, { initialQuery: opts?.initialQuery, initialTab: opts?.initialTab, isForNew: opts?.isForNew }, screen);
    const filled = tui.activeWorkspaceModal;
    if (tui.closed || !filled || filled === screen || filled.kind !== screen.kind) return;
    Object.assign(filled, whatStays(screen));
    renderNow();
  };

  const buildWorkspaceModal = async (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions, before?: ActiveWorkspaceModal): Promise<void> => {
    if (tui.closed) return;
    tui.keybindings.cancelLeader();
    if (tui.deps.sshActive && NOT_OVER_SSH.has(kind)) {
      setTransientStatus('This is about the computer here, and with --ssh you work on the other one only');
      renderNow();
      return;
    }
    const reach = tui.client.getState();
    const why = whyNoScreen(reach, kind);
    if (why) {
      setTransientStatus(why);
      renderNow();
      return;
    }
    const { rights } = reach;
    const hostGen = tui.hostGen;
    const switchGen = tui.sessionSwitchGen;
    const openSessionId = tui.activeSessionId;
    const modalGen = ++tui.modalGen;
    const isStaleOpen = (): boolean =>
      tui.closed
      || tui.hostGen !== hostGen
      || tui.modalGen !== modalGen
      || tui.sessionSwitchGen !== switchGen
      || tui.activeSessionId !== openSessionId
      || (before !== undefined && tui.activeWorkspaceModal !== before);
    if (!before) {
      cancelActiveOAuthIfAny();
      if (tui.modalResolve) {
        const prev = tui.modalResolve;
        tui.modalResolve = null;
        prev(null);
      }
      // Clear any active modal immediately before awaiting async RPCs so masked input submodes
      // or zombie pickers can never remain live while the replacement modal is loading.
      tui.activeWorkspaceModal = null;
      tui.modal = null;
    }

    if (kind === 'help') {
      openShortcutsModal();
      return;
    }
    renderNow();

    if (kind === 'autonomy') {
      const res = await tui.client.call<DecisionModelState & { configuredLevel?: AutonomyLevel }>('autonomy.get', { sessionId: tui.activeSessionId }).catch(() => null);
      if (isStaleOpen()) return;
      const level = getCurrentAutonomyLevel(tui);
      const curLvl = res?.configuredLevel ?? level;
      tui.decisionModel = { ...res, level };
      tui.activeWorkspaceModal = {
        kind: 'autonomy',
        selectedIndex: Math.max(0, AUTONOMY_LEVELS.indexOf(curLvl)),
        confirmingYolo: false,
      };
      syncSpinner();
      renderNow();
      return;
    }

    if (kind === 'theme') {
      const autoBase = deps.getEffectiveTheme('auto', tui.probedPalette?.background ? tui.probedPalette.mode : undefined);
      const autoEntry: TuiThemePalette = {
        ...autoBase,
        id: 'auto',
        name: `Auto (${tui.probedPalette?.mode === 'light' ? 'Light' : 'Dark'} Terminal)`,
      };
      const themes: readonly TuiThemePalette[] = [autoEntry, ...getAllTuiThemes(tui.dataDir)];
      const matchId = tui.themeId === 'system' ? 'auto' : tui.themeId;
      const idx = Math.max(0, themes.findIndex((t) => t.id === matchId));
      tui.activeWorkspaceModal = {
        kind: 'theme',
        themes,
        originalThemeId: tui.themeId,
        selectedIndex: idx,
      };
      renderNow();
      return;
    }

    if (kind === 'sessions') {
      const list: SessionsModal = {
        kind: 'sessions',
        sessions: sessionEntries(tui.client.getState()),
        screens: chatScreens(tui.client.getState(), tui.deps.sshActive === true),
        query: opts?.initialQuery ?? '',
        selectedIndex: 0,
      };
      list.selectedIndex = firstRow(list, tui);
      tui.activeWorkspaceModal = list;
      searchMessages(tui, actions, list);
      renderNow();
      return;
    }

    if (kind === 'import') { openImportScreen(tui, actions, opts?.initialTab); return; }

    if (kind === 'modules') {
      const { answer, problem } = await answered('The modules', tui.client.call<{
        modules?: Array<{ id: string; name: string; description?: string; enabled: boolean; builtIn?: boolean; bootError?: string }>;
      }>('modules.list', {}));
      if (isStaleOpen()) return;
      const modules: ModuleModalEntry[] = (answer?.modules ?? [])
        .filter((m) => !m.builtIn)
        .map((m) => ({
          id: m.id,
          name: m.name,
          description: m.description ?? m.name,
          enabled: isSwitchedOn(m),
          bootError: m.bootError,
        }));
      tui.activeWorkspaceModal = {
        kind: 'modules',
        modules,
        problem,
        query: '',
        selectedIndex: 0,
      };
      renderNow();
      return;
    }

    if (kind === 'plugins') {
      await openPluginsWorkspaceModal(tui, actions, isStaleOpen);
      return;
    }

    if (kind === 'panels') {
      await openPanelsWorkspaceModal(tui, actions, isStaleOpen);
      return;
    }
    if (kind === 'hosts') { await openHostsWorkspaceModal(tui, actions, opts, isStaleOpen); return; }
    if (kind === 'assistant') { await goToAssistant(tui, actions); return; }
    if (kind === 'assistant-list') { openAssistantScreen(tui, actions); return; }
    if (kind === 'assistant-settings') { openAssistantScreen(tui, actions, 'customize'); return; }
    if (kind === 'watched-checks') { openWatchedChecks(tui, renderNow, () => closeModal(null)); return; }
    if (kind === 'mail') { openMailScreen(tui, actions); return; }
    if (kind === 'calendar') { openCalendarScreen(tui, actions); return; }
    if (kind === 'dates') { openDatesScreen(tui, actions); return; }
    if (kind === 'check-ins') { openCheckInScreen(tui, actions); return; }
    if (kind === 'saved-links') { openSavedLinksScreen(tui, actions); return; }
    if (kind === 'about-you') { openAboutYouScreen(tui, actions); return; }
    if (kind === 'profile') { openProfileScreen(tui, actions); return; }
    if (kind === 'home') { openHomeScreen(tui, actions); return; }
    if (kind === 'ssh') { openSshScreen(tui, actions); return; }
    if (kind === 'cluster') { openMachineScreen(tui, actions); return; }
    if (kind === 'forges') { openForgeScreen(tui, actions); return; }
    if (kind === 'jira') { openJiraScreen(tui, actions); return; }
    if (kind === 'linear') { openLinearScreen(tui, actions); return; }
    if (kind === 'board') { openBoardScreen(tui, actions); return; }
    if (kind === 'proposals') { openProposalScreen(tui, actions); return; }
    if (kind === 'triggers') { openTriggerScreen(tui, actions); return; }
    if (kind === 'remote') { openRemoteScreen(tui, actions); return; }
    if (kind === 'linked') { openLinkedScreen(tui, actions); return; }
    if (kind === 'chat-handover') { openHandoverScreen(tui, actions); return; }
    if (kind === 'rooms') { openRoomScreen(tui, actions); return; }
    if (kind === 'projects') { openProjectsScreen(tui, actions); return; }
    if (kind === 'tailscale') { openTailscaleScreen(tui, actions); return; }
    if (kind === 'cloudflare') { openCloudflareScreen(tui, actions); return; }
    if (kind === 'measurements') { openMeasurementScreen(tui, actions); return; }
    if (kind === 'diagnostics') { openDiagnosticsScreen(tui, actions); return; }
    if (kind === 'outbox') { openOutboxScreen(tui, actions); return; }
    if (kind === 'copied-home') { openCopiedHomeScreen(tui, actions); return; }
    if (kind === 'queue') { openQueueScreen(tui, actions); return; }
    if (kind === 'fleet') { openFleetScreen(tui, actions); return; }
    if (kind === 'speech') { openSpeechScreen(tui, actions); return; }
    if (kind === 'keys') { openKeysScreen(tui, actions); return; }
    if (kind === 'purchases') { openPurchases(tui, actions); return; }
    if (kind === 'usage') { openUsageScreen(tui, actions, usagePeriodOf(opts?.initialQuery ?? '')); return; }

    if (kind === 'settings') {
      const cur = getActiveSession(tui);
      const { notRead, ask, stored: read } = reader();
      /** Otherwise only rows are shown that need none of this. */
      const isEverythingHere = rights === undefined;
      const stored = (key: string): ReturnType<typeof read> => (isEverythingHere ? read(key) : Promise.resolve(undefined));
      const readingBackups = isEverythingHere ? readBackupModels((method, params) => tui.client.call(method, params)) : undefined;
      const newChatsDriver = isEverythingHere ? programOfNewChats(tui.client) : undefined;
      const [
        compactRes,
        maxToolRoundsRes,
        sandboxRes,
        automationRes,
        cloudflareRes,
        signInRes,
        showThinkingRes,
        showUsageRes,
        modRes,
        autonomyRes,
        providersRes,
        mcpRes,
        programSwitches,
        historyRes,
        languageRes,
        decisionModel,
        agentModels,
        newModelRes,
        contextSize,
        backupModels,
      ] = await Promise.all([
        stored('context.autoCompactThreshold'),
        stored('agent.maxToolRounds'),
        stored(SANDBOX_FOR_COMMANDS.key),
        stored(SCHEDULES_AND_WATCHERS.key),
        stored('remote.cloudflareHostname'),
        stored(SIGN_IN_SETTING),
        stored('display.showThinking'),
        stored('display.showUsage'),
        mayCall(rights, 'modules.list') ? ask('open:modules', tui.client.call<{ modules?: Array<{ id?: string; enabled: boolean; builtIn?: boolean }> }>('modules.list', {})) : undefined,
        tui.client.call<DecisionModelState>('autonomy.get', { sessionId: openSessionId }).catch(() => null),
        tui.client.call<{ providers?: Array<{ id: string; configured: boolean }> }>('providers.list', { waitForPlugins: false }).catch(() => null),
        mayCall(rights, 'mcp.servers.list') ? ask('open:mcp', tui.client.call<{ servers?: Array<unknown> }>('mcp.servers.list', {})) : undefined,
        Promise.all([...PROGRAM_SWITCHES, ...OWN_AGENT_SWITCHES, ...USAGE_SWITCHES].map(async (option): Promise<SettingsModalEntry> => ({
          id: `toggle:${option.key}`,
          category: 'Models',
          label: USAGE_SWITCHES.includes(option) ? `Usage History: ${option.label}` : option.label,
          description: option.description,
          kind: 'toggle',
          settingKey: option.key,
          values: option.values,
          value: isSwitchOn(option, (await stored(option.key))?.value) ? 'on' : 'off',
        }))),
        stored(HISTORY_AS_TEXT.key),
        isEverythingHere ? ask('open:speech-language', tui.client.call<{ value?: unknown }>('settings.get', { key: SPEECH_LANGUAGE_SETTING })) : undefined,
        isEverythingHere ? ask(DECISION_MODEL_ENTRY, loadDecisionModel((method, params) => tui.client.call(method, params))) : undefined,
        isEverythingHere ? ask(AGENT_MODELS_ENTRY, readAgentModels((method, params) => tui.client.call(method, params))) : undefined,
        newChatsDriver === undefined ? undefined : ask(NEW_MODEL_ENTRY, tui.client.call<{ value?: unknown }>('settings.get', { key: modelSettingKey(newChatsDriver) })),
        isEverythingHere && cur.driverId === 'native' && cur.model ? loadContextSize((method, params) => tui.client.call(method, params), cur.model).catch(() => undefined) : undefined,
        readingBackups && ask(BACKUP_MODELS_ENTRY, readingBackups),
        readingBackups && ask(DIFFICULTY_MODELS_ENTRY, readingBackups),
      ]);
      if (isStaleOpen()) return;
      const signInProvider = signInProviderIn(signInRes);
      tui.decisionModel = { ...autonomyRes, level: getCurrentAutonomyLevel(tui) };
      const newModel = typeof newModelRes?.value === 'string' && newModelRes.value ? newModelRes.value : undefined;
      const optInMods = modRes?.modules?.filter((m) => !m.builtIn);
      const enabledModCount = optInMods?.filter((m) => m.enabled).length;
      const mcpServerCount = mcpRes?.servers?.length;
      const compactVal = typeof compactRes?.value === 'number' || typeof compactRes?.value === 'string'
        ? String(compactRes.value)
        : '80';
      const rawMaxToolRounds = maxToolRoundsRes?.value;
      const parsedMaxToolRounds = typeof rawMaxToolRounds === 'number'
        ? rawMaxToolRounds
        : (typeof rawMaxToolRounds === 'string' && /^\d+$/.test(rawMaxToolRounds.trim()) ? Number(rawMaxToolRounds.trim()) : Number.NaN);
      const maxToolRoundsVal = Number.isInteger(parsedMaxToolRounds) && parsedMaxToolRounds >= 0
        ? String(parsedMaxToolRounds)
        : '200';
      const baseMaxToolRoundsChoices = ['50', '100', '200', '500', '1000', '0'];
      const maxToolRoundsChoices = baseMaxToolRoundsChoices.includes(maxToolRoundsVal)
        ? baseMaxToolRoundsChoices
        : [maxToolRoundsVal, ...baseMaxToolRoundsChoices];
      const sandboxOn = isSwitchOn(SANDBOX_FOR_COMMANDS, sandboxRes?.value);
      const automationOn = isSwitchOn(SCHEDULES_AND_WATCHERS, automationRes?.value);
      const switchValue = (settingKey: string): 'on' | 'off' => (isModuleSwitchOn(settingKey, modRes?.modules) ? 'on' : 'off');
      const thinkingOn = showThinkingRes?.value !== undefined && showThinkingRes?.value !== null
        ? Boolean(showThinkingRes.value)
        : tui.showThinking;
      const usageOn = showUsageRes?.value !== undefined && showUsageRes?.value !== null
        ? Boolean(showUsageRes.value)
        : tui.showUsage;
      setReplyDetails(tui, deps.verbose ? tui.showThinking : thinkingOn, deps.quiet ? tui.showUsage : usageOn);
      const cloudflareHost = typeof cloudflareRes?.value === 'string' && cloudflareRes.value.trim()
        ? cloudflareRes.value.trim()
        : 'none';
      const spokenLanguage = speechLanguage(languageRes?.value);
      const historyTokens = isHistoryTokens(historyRes?.value) ? historyRes.value : HISTORY_AS_TEXT.initial;
      const curAutonomy = getGeneralAutonomyLevel(tui);
      const themeChoices = ['auto', ...getAllTuiThemes(tui.dataDir).map((t) => t.id)];
      const entries: SettingsModalEntry[] = [
        // 1. Autonomy
        {
          id: 'cycle:autonomy',
          category: 'Autonomy',
          label: 'Autonomy Level',
          description: 'How much GoodVibes does without asking you: off, low, medium, high, max or yolo.',
          kind: 'cycle',
          value: curAutonomy,
          choices: [...AUTONOMY_LEVELS],
        },
        decisionModelEntry(decisionModel),
        {
          id: 'toggle:sandbox',
          category: 'Autonomy',
          label: SANDBOX_FOR_COMMANDS.label,
          description: SANDBOX_FOR_COMMANDS.description,
          kind: 'toggle',
          settingKey: SANDBOX_FOR_COMMANDS.key,
          value: sandboxOn ? 'on' : 'off',
        },
        // 2. Models
        {
          id: 'open:model',
          category: 'Models',
          label: 'Model of This Chat',
          description: 'Look through the models and choose one. In a chat with another program they are the ones it has for your account.',
          kind: 'action',
          value: cur.model ?? 'default',
        },
        {
          id: 'cycle:driver',
          category: 'Models',
          label: 'Program of This Chat',
          description: 'Who answers here: GoodVibes\' own agent, Claude Code, Codex, OpenCode, Muse, Antigravity or an ACP agent.',
          kind: 'cycle',
          value: cur.driverId,
          choices: [...DRIVER_IDS],
        },
        ...(newChatsDriver === undefined ? [] : [{
          id: NEW_MODEL_ENTRY,
          category: 'Models',
          label: 'Model for New Chats and Agents',
          description: `New chats begin with this model of ${nameOfProgram(newChatsDriver)}, and agents too as long as there are no Models for Agents. They keep it when you change it here. A model you choose in a chat becomes this one too.`,
          kind: 'action' as const,
          value: newModel ?? (newChatsDriver === 'native' ? 'automatic' : 'its own default'),
        }]),
        // The list of another program's models has its own default in it.
        ...(newChatsDriver !== 'native' || newModel === undefined ? [] : [{
          id: AUTOMATIC_MODEL_ENTRY,
          category: 'Models',
          label: 'Automatic Model for New Chats and Agents',
          description: `GoodVibes then takes one that is ready, instead of ${newModel}.`,
          kind: 'action' as const,
          value: 'switch to it',
        }]),
        ...(isEverythingHere ? [{
          id: AGENT_MODELS_ENTRY,
          category: 'Models',
          label: 'Models for Agents',
          description: 'Agents can have other models than the chat that starts them. The chat chooses among these.',
          kind: 'action' as const,
          value: agentModels === undefined ? '' : agentModels.length === 0 ? 'like new chats' : agentModels.map(agentModelName).join(', '),
        }, ...backupModelEntries(backupModels)] : []),
        {
          id: LEVEL_ROW,
          category: 'Models',
          label: 'Reasoning Effort',
          description: 'How much models that can think do so; "auto" is up to the model. A program keeps the level you pick for it with /effort.',
          kind: 'cycle',
          settingKey: LEVEL_SETTING,
          value: thinkingLevel(tui),
          choices: [...REASONING_CHOICES],
        },
        {
          id: 'open:usage',
          category: 'Models',
          label: 'Usage History',
          description: 'Tokens and cost over time, by program, model, project and conversation, with your own prices.',
          kind: 'action',
          value: 'Show Usage',
        },
        ...programSwitches,
        {
          id: 'cycle:historyTokens',
          category: 'Models',
          label: `${HISTORY_AS_TEXT.label} (tokens)`,
          description: HISTORY_AS_TEXT.description,
          kind: 'cycle',
          settingKey: HISTORY_AS_TEXT.key,
          value: String(historyTokens),
          choices: [...new Set([HISTORY_AS_TEXT.least, 4_000, 8_000, HISTORY_AS_TEXT.initial, 32_000, 48_000, HISTORY_AS_TEXT.most, historyTokens])]
            .sort((a, b) => a - b).map(String),
        },
        {
          id: 'open:program-accounts',
          category: 'Models',
          label: 'Accounts of Other Programs',
          description: 'Claude Code, Codex and the other programs: their accounts, sign-in, settings, variables and models.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'cycle:authProvider',
          category: 'Models',
          label: 'Provider to Sign In To',
          description: 'The one /login signs in to when you give it no name. With none, /login shows the list.',
          kind: 'cycle',
          settingKey: SIGN_IN_SETTING,
          value: signInProvider ?? NO_SIGN_IN_PROVIDER,
          choices: [...SIGN_IN_PROVIDERS],
        },
        // 3. Appearance
        {
          id: 'cycle:theme',
          category: 'Appearance',
          label: 'Theme',
          description: 'The colors of this app. "auto" is light or dark, as your terminal is. Your own themes are in the list too.',
          kind: 'cycle',
          settingKey: 'display.theme',
          value: tui.themeId,
          choices: themeChoices,
        },
        {
          id: 'toggle:showThinking',
          category: 'Appearance',
          label: 'Show Thinking',
          description: 'Show what the model thinks in each reply. When off, it takes one row that can be opened.',
          kind: 'toggle',
          settingKey: 'display.showThinking',
          value: thinkingOn ? 'on' : 'off',
        },
        {
          id: 'toggle:showUsage',
          category: 'Appearance',
          label: 'Show Tokens and Cost',
          description: 'Show below each reply how many tokens it took and about what it cost.',
          kind: 'toggle',
          settingKey: 'display.showUsage',
          value: usageOn ? 'on' : 'off',
        },
        // 4. Context
        {
          id: 'cycle:compact',
          category: 'Context',
          label: 'Shorten a Chat at (%)',
          description: 'When a chat takes this much of what the model can read at once, it is shortened by itself.',
          kind: 'cycle',
          settingKey: 'context.autoCompactThreshold',
          value: compactVal,
          choices: ['65', '75', '80', '85', '90'],
        },
        ...(contextSize ? [contextSize] : []),
        {
          id: 'cycle:maxToolRounds',
          category: 'Context',
          label: 'Tool Rounds in a Reply',
          description: 'How often GoodVibes\' own agent may use tools one after another in one reply. 0 is as often as it needs.',
          kind: 'cycle',
          settingKey: 'agent.maxToolRounds',
          value: maxToolRoundsVal,
          choices: maxToolRoundsChoices,
        },
        {
          id: 'toggle:memory',
          category: 'Context',
          label: 'Memory',
          description: 'Remember by itself what matters beyond a chat, about you and your projects.',
          kind: 'toggle',
          settingKey: 'memory.enabled',
          value: switchValue('memory.enabled'),
        },
        {
          id: 'open:context',
          category: 'Context',
          label: 'What the Model Reads',
          description: 'How much of the model\'s window this chat takes, and what takes it.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'open:compaction',
          category: 'Context',
          label: 'Shortened Before',
          description: 'When this chat was shortened, by how much, and how to take that back.',
          kind: 'action',
          value: 'Open',
        },
        // 5. Workspace
        {
          id: 'open:changes',
          category: 'Workspace',
          label: 'Changes',
          description: 'What was changed in the project since the last commit, and in this chat.',
          kind: 'action',
          value: changesValue(),
        },
        {
          id: 'open:sessions',
          category: 'Workspace',
          label: 'Chats',
          description: 'Open another chat, or begin a new one.',
          kind: 'action',
          value: String(listedChats(tui.client.getState()).length),
        },
        {
          id: 'open:assistant-settings',
          category: 'Workspace',
          label: ASSISTANT_NAME,
          description: 'Its name and look, how it talks and works, what it looks at, when it briefs you, and which channel gets what it writes.',
          kind: 'action',
          value: tui.assistant.chatId === undefined ? 'Open' : tui.assistant.name,
        },
        {
          id: 'open:bookmarks',
          category: 'Workspace',
          label: 'Bookmarks',
          description: 'The replies and pieces of code you saved: find, copy or remove them.',
          kind: 'action',
          value: tui.bookmarks.problem() === undefined ? String(tui.bookmarks.list().length) : "Can't be read",
        },
        {
          id: 'open:mail',
          category: 'Workspace',
          label: 'Mail',
          description: 'Read, answer and write mail with your email accounts, open or save the files that came with it, and connect mailboxes.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'open:calendar',
          category: 'Workspace',
          label: 'Calendar',
          description: 'See your events by days, add and change them, answer invitations, and connect other calendars.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'open:dates',
          category: 'Workspace',
          label: DATES_ENTRY,
          description: 'Birthdays and other dates GoodVibes reminds you of, the gifts there were for them, and your plans.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'open:check-ins',
          category: 'Workspace',
          label: 'Check-ins',
          description: 'A journal of your days: write down how you are, and read what you wrote before.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'open:saved-links',
          category: 'Workspace',
          label: 'Saved Links',
          description: 'Web pages you or the agent saved, which are the bookmarks of the web app: find, open and add them.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'open:about-you',
          category: 'Workspace',
          label: 'About You',
          description: 'Your name, email address and time zone, and the notes about you, each of which the agent is told or not.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'open:profile',
          category: 'Workspace',
          label: 'Profile',
          description: 'Your name and links, a calendar of the tokens you used, your streaks and the plugins used most.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'open:home',
          category: 'Workspace',
          label: 'Home Assistant',
          description: 'See the devices in your home by their rooms, and switch them on and off.',
          kind: 'action',
          value: 'Open',
        },
        // 6. Extensions
        {
          id: 'open:mcp',
          category: 'Extensions',
          label: 'MCP Servers',
          description: 'Add, change and remove servers that bring tools along, or take over those in the project\'s .mcp.json.',
          kind: 'action',
          value: mcpServerCount === undefined ? 'Open' : String(mcpServerCount),
        },
        {
          id: 'open:modules',
          category: 'Extensions',
          label: 'Modules',
          description: 'Switch parts of GoodVibes on and off. One that is off takes no memory and no time.',
          kind: 'action',
          value: optInMods ? `${enabledModCount} of ${optInMods.length} on` : 'Open',
        },
        // 7. Automation
        {
          id: 'toggle:automation',
          category: 'Automation',
          label: 'Schedules and Watchers',
          description: SCHEDULES_AND_WATCHERS.description,
          kind: 'toggle',
          settingKey: SCHEDULES_AND_WATCHERS.key,
          value: automationOn ? 'on' : 'off',
        },
        {
          id: 'toggle:telemetry',
          category: 'Automation',
          label: 'Measurements',
          description: 'Keep on this computer how long replies, tools and decisions take. Tokens and costs are always in /usage.',
          kind: 'toggle',
          settingKey: 'telemetry.enabled',
          value: switchValue('telemetry.enabled'),
        },
        {
          id: 'toggle:voice',
          category: 'Automation',
          label: 'Voice',
          description: 'Speak to GoodVibes and have replies read aloud.',
          kind: 'toggle',
          settingKey: 'voice.enabled',
          value: switchValue('voice.enabled'),
        },
        {
          id: 'open:speech-language',
          category: 'Automation',
          label: 'Language You Speak',
          description: 'For the microphone and the wake word of the web app. Automatic takes the language of the browser you speak to.',
          kind: 'action',
          value: spokenLanguage ? speechLanguageName(spokenLanguage) : AUTOMATIC_LANGUAGE,
        },
        {
          id: 'open:speech',
          category: 'Automation',
          label: 'Speech Services',
          description: 'What listens, writes down, answers and speaks when you talk with GoodVibes, each with its model, and the services that do it, also your own speech server.',
          kind: 'action',
          value: 'Open',
        },
        {
          id: 'toggle:devices',
          category: 'Automation',
          label: 'Paired Devices',
          description: 'Let the phones and other devices you paired connect to GoodVibes.',
          kind: 'toggle',
          settingKey: 'devices.enabled',
          value: switchValue('devices.enabled'),
        },
        {
          id: 'toggle:channels',
          category: 'Automation',
          label: 'Channels',
          description: 'Write to GoodVibes from Telegram, Discord, Slack, WhatsApp, ntfy, Home Assistant and others, and get its answers there.',
          kind: 'toggle',
          settingKey: 'channels.enabled',
          value: switchValue('channels.enabled'),
        },
        // 8. System
        {
          id: 'info:cloudflare',
          category: 'System',
          label: 'Cloudflare Tunnel',
          description: 'The name of your own tunnel GoodVibes may be opened at. goodvibes pair uses it too. Enter changes it.',
          kind: 'info',
          settingKey: 'remote.cloudflareHostname',
          value: cloudflareHost,
        },
        {
          id: 'open:setup',
          category: 'System',
          label: 'Setup',
          description: 'Go through what matters at first: model, sign-in, channels, autonomy and more.',
          kind: 'action',
          value: 'Open',
        },
        ...versionEntries(),
      ];
      const settings: Extract<ActiveWorkspaceModal, { kind: 'settings' }> = {
        kind: 'settings',
        sessionId: openSessionId,
        entries: entries.filter(({ id }) => hasSetting(reach, id)).map((entry) => {
          const problem = notRead.get(entry.id)
            ?? (entry.settingKey === undefined ? undefined : notRead.get(moduleBehind(entry.settingKey) ? 'open:modules' : entry.settingKey));
          if (problem === undefined) return entry;
          // What opens a screen still does.
          if (entry.kind === 'action') return { ...entry, value: 'not loaded' };
          return { ...entry, kind: 'info', value: 'not loaded', description: `${problem} Press Enter to load it again.`, isNotRead: true };
        }),
        query: '',
        selectedIndex: 0,
        topicIndex: 0,
        focusRegion: 'rows',
        providers: providersRes?.providers,
        mcpServerCount,
        modulesEnabled: enabledModCount,
        modulesTotal: optInMods?.length,
      };
      tui.activeWorkspaceModal = settings;
      refreshGit();
      if (isEverythingHere) showVersions(tui, { renderNow }, settings);
      findPrograms();
      syncSpinner();
      renderNow();
      return;
    }

    if (kind === 'context') {
      tui.activeWorkspaceModal = { kind: 'context', sessionId: openSessionId, scrollBack: 0 };
      renderNow();
      return;
    }

    if (kind === 'compaction') {
      const { answer, problem } = await answered('The snapshots', tui.client.call<{
        snapshots?: Array<{
          snapshotId: string;
          timestamp: number;
          trigger: string;
          messagesBefore: number;
          messagesAfter: number;
          tokensBeforeEstimate: number;
          tokensAfterEstimate: number;
        }>;
      }>('compaction.snapshots', { sessionId: openSessionId }));
      if (isStaleOpen()) return;
      const fetched: CompactionHistoryEntry[] = (answer?.snapshots ?? []).map((s) => {
        const d = new Date(s.timestamp);
        return {
          snapshotId: s.snapshotId,
          createdAt: Number.isNaN(d.getTime()) ? 'invalid-date' : d.toISOString(),
          trigger: s.trigger === 'manual' ? 'manual' : 'auto',
          beforeMessages: s.messagesBefore,
          afterMessages: s.messagesAfter,
          beforeTokens: s.tokensBeforeEstimate,
          afterTokens: s.tokensAfterEstimate,
        };
      });
      const entries = fetched.length > 0 ? fetched : [...tui.compactionHistory];
      tui.activeWorkspaceModal = { kind: 'compaction', sessionId: openSessionId, entries, problem, selectedIndex: 0 };
      renderNow();
      return;
    }

    if (kind === 'bookmarks') {
      tui.activeWorkspaceModal = { kind: 'bookmarks', query: '', selectedIndex: 0 };
      renderNow();
      return;
    }

    if (kind === 'changes') {
      await openChangesModal(tui, { renderNow, setTransientStatus, refreshGit });
      return;
    }

    if (kind === 'mcp') {
      const { servers = [], problem } = await readMcpServers(tui);
      if (isStaleOpen()) return;
      const wm: Extract<ActiveWorkspaceModal, { kind: 'mcp' }> = {
        kind: 'mcp',
        mode: 'browse',
        codeDraft: '',
        servers,
        problem,
        query: '',
        selectedIndex: 0,
        formField: 0,
        form: NEW_MCP_FORM,
      };
      tui.activeWorkspaceModal = wm;
      keepMcpModalUpToDate(tui, wm, renderNow);
      renderNow();
      return;
    }

    if (kind === 'model') {
      const isForNew = opts?.isForNew === true;
      const program = isForNew ? programOf({ driverId: programOfNewChats(tui.client) ?? 'native', model: undefined }) : programOf(getActiveSession(tui));
      if (program) {
        await pickProgramModel(program, isForNew);
        return;
      }
      const curModel = isForNew ? await modelOfNewChats('native') : getActiveSession(tui).model;
      const [{ answer: catRes, problem }, provListRes, places] = await Promise.all([
        answered('The models', tui.client.call<RpcModelCatalogResponse>('models.catalog', { waitForPlugins: false })),
        tui.client.call<{ providers?: Array<{ id: string; displayName?: string; name?: string }> }>('providers.list', { waitForPlugins: false }).catch(() => null),
        readPinnedModels(tui.client),
      ]);
      if (isStaleOpen()) return;
      const providerNames: Record<string, string> = {};
      for (const p of provListRes?.providers ?? []) {
        const label = p.displayName ?? p.name;
        if (label) providerNames[p.id] = label;
      }
      const models: ModelCatalogEntry[] = catRes && Array.isArray(catRes.models) && catRes.models.length > 0
        ? catRes.models.map((m) => mapRpcModelToEntry(m, curModel))
        : await buildFallbackModelsFromProviders(curModel);
      if (isStaleOpen()) return;
      const ticket = ++tui.modelCatalogLoadSeq;
      const initQ = opts?.initialQuery?.trim() ?? '';
      const matchedExactProvider = initQ && models.some((m) => m.provider.toLowerCase() === initQ.toLowerCase())
        ? models.find((m) => m.provider.toLowerCase() === initQ.toLowerCase())!.provider
        : null;
      const nextModelModal: Extract<ActiveWorkspaceModal, { kind: 'model' }> = {
        kind: 'model',
        sessionId: openSessionId,
        isForNew,
        ...(isForNew ? { modelOfNew: curModel } : {}),
        models: places ? placeModels(models, places) : models,
        places,
        providerNames,
        selectedProvider: matchedExactProvider,
        query: matchedExactProvider ? '' : initQ,
        categoryFilter: 'all',
        availableOnly: false,
        groupBy: 'provider',
        selectedIndex: 0,
        refreshing: false,
        ...(models.length === 0 && problem !== undefined ? { statusNotice: problem } : {}),
        lists: modelListsOf(catRes ?? null),
        loadTicket: ticket,
      };
      tui.activeWorkspaceModal = nextModelModal;
      renderNow();
      // Auto-refresh live models asynchronously if the catalog is stale, empty, or the daemon predates `models.catalog`
      const needsRefresh =
        !catRes
        || !Array.isArray(catRes.models)
        || Boolean(catRes.stale)
        || (catRes.sources?.modelsDev === 0 && catRes.sources?.liveProviders === 0);
      if (needsRefresh && mayCall(rights, 'models.refresh')) {
        triggerModelWorkspaceRefresh(nextModelModal, false);
      }
      return;
    }

    if (kind === 'providers') {
      const providers = await loadProvidersForModal();
      if (isStaleOpen()) return;
      const initialQuery = opts?.initialQuery ?? '';
      const initialFilter: ProviderFilterTab =
        opts?.initialTab === 'subscriptions' || opts?.initialTab === 'configured' || opts?.initialTab === 'unconfigured'
          ? opts.initialTab
          : 'all';
      const nextProvModal: Extract<ActiveWorkspaceModal, { kind: 'providers' }> = {
        kind: 'providers',
        providers,
        problem: providersProblem,
        query: initialQuery,
        filter: initialFilter,
        selectedIndex: 0,
        mode: 'browse',
        keyDraft: '',
        codeDraft: '',
        refreshing: false,
        loadTicket: ++tui.modelCatalogLoadSeq,
      };
      tui.activeWorkspaceModal = nextProvModal;
      showProgramAccounts(tui, actions, nextProvModal, opts?.signInTo);
      // The search finds a name also inside of others.
      const named = providers.find(({ id }) => id.toLowerCase() === initialQuery.trim().toLowerCase());
      if (named) reconcileProviderSelection(nextProvModal, named.id);
      if (opts?.opensConnection && named?.connection) {
        openConnection(tui, actions, nextProvModal, named.connection);
        return;
      }
      if (opts?.opensConnection && named && openProviderForm(tui, actions, nextProvModal, named)) return;
      const adding = providers.find(({ connection }) => connection === 'new');
      if (opts?.opensConnection && initialQuery && !named && adding) {
        nextProvModal.query = '';
        nextProvModal.statusNotice = modelFromNowhere(initialQuery);
        reconcileProviderSelection(nextProvModal, adding.id);
        renderNow();
        return;
      }
      if (opts?.autoConfigure && initialQuery) {
        const matched = named ?? filterProviderModalEntries(providers, initialQuery, initialFilter)[0]
          ?? filterProviderModalEntries(providers, initialQuery, 'all')[0];
        if (matched?.connection) {
          openConnection(tui, actions, nextProvModal, matched.connection);
          return;
        }
        if (matched && !matched.program) {
          if (matched.subscriptionProvider) {
            startSubscriptionAuthFlow(nextProvModal, matched.subscriptionProvider);
            return;
          }
          if (openProviderForm(tui, actions, nextProvModal, matched)) return;
          nextProvModal.mode = 'set-key';
          nextProvModal.setKeyTarget = {
            id: matched.id,
            displayName: matched.displayName,
            apiKeyEnv: matched.apiKeyEnv,
          };
        }
      }
      renderNow();
      return;
    }

    if (kind === 'program-accounts') {
      openProgramAccounts(tui, actions, opts?.initialQuery);
      return;
    }

    if (kind === 'drivers') {
      const { answer, problem } = await answered('The programs', tui.client.call<{
        drivers: Array<{ id: string; displayName: string; installed: boolean; authenticated?: boolean; signInUnknown?: boolean; models?: readonly string[] }>;
      }>('drivers.status', {}));
      if (isStaleOpen()) return;
      const curDriver = getActiveSession(tui).driverId;
      const entries: DriverModalEntry[] = (answer?.drivers ?? []).map((d) => ({
        ...d,
        displayName: d.displayName ?? d.id,
        active: d.id === curDriver,
      }));
      const activeIdx = Math.max(0, entries.findIndex((d) => d.active));
      tui.activeWorkspaceModal = {
        kind: 'drivers',
        sessionId: openSessionId,
        drivers: entries,
        problem,
        selectedIndex: activeIdx,
      };
      renderNow();
      if (rights === undefined) showProgramSetups(tui, { renderNow }, tui.activeWorkspaceModal);
      return;
    }

    if (kind === 'permissions') {
      const [rules, neverRun, exposures] = await Promise.all([
        answered('The rules', tui.client.call<{ rules: PermissionRuleEntry[] }>('permissions.rules.list', {})),
        answered('The patterns', tui.client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.list', {})),
        answered('The list', tui.client.call<{ exposures: ExposureEntry[] }>('exposure.list', { sessionId: openSessionId })),
      ]);
      if (isStaleOpen()) return;
      const initTab: PermissionsTab =
        opts?.initialTab === 'never-run' || opts?.initialTab === 'exposure' ? opts.initialTab : 'rules';
      tui.activeWorkspaceModal = {
        kind: 'permissions',
        sessionId: openSessionId,
        tab: initTab,
        rules: rules.answer?.rules ?? [],
        neverRun: neverRun.answer?.patterns ?? [],
        exposures: exposures.answer?.exposures ?? [],
        problems: { rules: rules.problem, 'never-run': neverRun.problem, exposure: exposures.problem },
        selectedIndex: 0,
        addingNeverRun: false,
        neverRunDraft: '',
      };
      renderNow();
      return;
    }

    if (kind === 'effort') {
      await pickEffort();
      return;
    }

    if (kind === 'speech-language') {
      await pickSpeechLanguage();
      return;
    }

    if (kind !== 'setup') {
      const data = await loadResourceInspector(tui, kind);
      if (isStaleOpen()) return;
      tui.activeWorkspaceModal = {
        kind: 'inspector',
        resourceKind: kind,
        ...(kind === 'checkpoints' ? { sessionId: openSessionId } : {}),
        title: data.title,
        subtitle: data.subtitle,
        emptyMessage: data.emptyMessage,
        primaryHint: data.primaryHint,
        deleteHint: data.deleteHint,
        isOnlyShown: data.isOnlyShown,
        items: data.items,
        query: opts?.initialQuery ?? '',
        selectedIndex: 0,
      };
      renderNow();
      if (kind === 'memory') void searchMemories(tui, { renderNow }, tui.activeWorkspaceModal);
      if (kind === 'hooks') followHooks(tui, { renderNow }, tui.activeWorkspaceModal);
      if (data.nextCursor !== undefined) void showContracts(tui, { renderNow }, tui.activeWorkspaceModal, data);
      return;
    }

    // `setup` (Onboarding Wizard across all 11 ONBOARDING_TOPICS backed by real daemon settings)
    const cur = getActiveSession(tui);
    const { notRead, ask, stored } = reader();
    const readBoolSetting = async (key: string, fallback: boolean): Promise<boolean> => Boolean((await stored(key))?.value ?? fallback);
    const isOn = (settingKey: string): boolean => isModuleSwitchOn(settingKey, setupModulesRes?.modules);
    const readStringSetting = async (key: string, fallback: string): Promise<string> => String((await stored(key))?.value ?? fallback);
    const [
      sandboxEnabled,
      cloudflareDomain,
      automationEnabled,
      setupModulesRes,
      signInRes,
      advancedCompactPct,
      advancedMaxToolRounds,
    ] = await Promise.all([
      readBoolSetting(SANDBOX_FOR_COMMANDS.key, SANDBOX_FOR_COMMANDS.isOnByDefault),
      readStringSetting('remote.cloudflareHostname', ''),
      readBoolSetting(SCHEDULES_AND_WATCHERS.key, SCHEDULES_AND_WATCHERS.isOnByDefault),
      ask('modules', tui.client.call<{ modules?: Array<{ id?: string; enabled: boolean }> }>('modules.list', {})),
      stored(SIGN_IN_SETTING),
      readStringSetting('context.autoCompactThreshold', '80'),
      readStringSetting('agent.maxToolRounds', '200'),
    ]);
    if (isStaleOpen()) return;

    const fieldsByTopic: Record<OnboardingTopic, OnboardingField[]> = {
      model: [
        { id: 'driver', label: 'Program', kind: 'text', description: 'Who answers in this chat. Space or Enter goes on to the next one.', value: nameOfProgram(cur.driverId) },
        { id: 'model', label: 'Model', kind: 'modelPicker', description: 'The model that answers. Type its name, or go through them with Space or Enter.', value: cur.model ?? 'auto' },
        { id: 'theme', label: 'Theme', kind: 'text', description: 'The colors of this app; "auto" is light or dark, as your terminal is. Space or Enter goes on to the next one.', value: tui.themeId },
      ],
      'sign-in': [
        { id: SIGN_IN_SETTING, label: 'Provider to Sign In To', kind: 'text', description: 'The one /login signs in to when you give it no name. Space or Enter goes on to the next one.', value: signInProviderIn(signInRes) ?? NO_SIGN_IN_PROVIDER },
      ],
      'chat-apps': [
        { id: 'channels.enabled', label: 'Channels', kind: 'checklist', description: 'Write to GoodVibes from Telegram, Discord, Slack, WhatsApp and others, and get its answers there.', value: isOn('channels.enabled') },
      ],
      cloudflare: [
        { id: 'remote.cloudflareHostname', label: 'Cloudflare Tunnel', kind: 'text', description: 'The name of your own tunnel GoodVibes may be opened at, such as goodvibes.example.com. goodvibes pair uses it too.', value: cloudflareDomain },
      ],
      safety: [
        { id: 'autonomy', label: 'Autonomy Level', kind: 'text', description: 'How much GoodVibes does without asking you, from off to yolo. Space or Enter goes on to the next one.', value: getGeneralAutonomyLevel(tui) },
        { id: SANDBOX_FOR_COMMANDS.key, label: SANDBOX_FOR_COMMANDS.label, kind: 'checklist', description: SANDBOX_FOR_COMMANDS.description, value: sandboxEnabled },
      ],
      memory: [
        { id: 'memory.enabled', label: 'Memory', kind: 'checklist', description: 'Remember by itself what matters beyond a chat, about you and your projects', value: isOn('memory.enabled') },
      ],
      telemetry: [
        { id: 'telemetry.enabled', label: 'Measurements', kind: 'checklist', description: 'Keep on this computer how long replies, tools and decisions take', value: isOn('telemetry.enabled') },
      ],
      automation: [
        { id: SCHEDULES_AND_WATCHERS.key, label: 'Schedules and Watchers', kind: 'checklist', description: SCHEDULES_AND_WATCHERS.description, value: automationEnabled },
      ],
      'devices-voice': [
        { id: 'voice.enabled', label: 'Voice', kind: 'checklist', description: 'Speak to GoodVibes and have replies read aloud', value: isOn('voice.enabled') },
        { id: 'devices.enabled', label: 'Paired Devices', kind: 'checklist', description: 'Let the phones and other devices you paired connect', value: isOn('devices.enabled') },
      ],
      'provider-behaviour': [
        { id: LEVEL_SETTING, label: 'Reasoning Effort', kind: 'text', description: 'How much models that can think do so; "auto" is up to the model. Space or Enter goes on to the next level.', value: thinkingLevel(tui) },
      ],
      advanced: [
        { id: 'context.autoCompactThreshold', label: 'Shorten a Chat at (%)', kind: 'text', description: 'When a chat takes this much of what the model can read at once, it is shortened by itself.', value: advancedCompactPct },
        { id: 'agent.maxToolRounds', label: 'Tool Rounds in a Reply', kind: 'text', description: 'How often GoodVibes\' own agent may use tools one after another in one reply. 0 is as often as it needs.', value: advancedMaxToolRounds },
      ],
    };
    for (const fields of Object.values(fieldsByTopic)) {
      for (const [at, field] of fields.entries()) {
        const problem = notRead.get(moduleBehind(field.id) ? 'modules' : field.id);
        if (problem) fields[at] = { ...field, description: `${problem} It stays as it is unless you change it here.` };
      }
    }
    const setup: Extract<ActiveWorkspaceModal, { kind: 'setup' }> = {
      kind: 'setup',
      sessionId: openSessionId,
      topicIndex: 0,
      selectedIndex: 0,
      fieldsByTopic,
    };
    tui.activeWorkspaceModal = setup;
    loadSetupModels(tui, setup, cur.driverId);
    findPrograms();
    renderNow();
  };


  const completeComposerToken = (): void => {
    const line = tui.composer.getDisplayText();
    const cursor = tui.composer.getCursor();
    const before = line.slice(0, cursor);
    const after = line.slice(cursor);

    // Here nothing in the project fits, or its files are on another computer.
    if (begunMention(before) !== undefined) {
      if (tui.deps.sshActive) setTransientStatus('With --ssh, names of files here can\'t be completed. Write the whole path on the other computer.');
      return;
    }

    if (before.startsWith('/') && !before.includes(' ')) {
      const partial = before.slice(1).toLowerCase();
      const reach = tui.client.getState();
      const coreNames = tui.commands.filter((c) => CORE_SLASH_COMMANDS.has(c.name) && hasCommand(reach, c.name)).map((c) => c.name);
      const pluginNames = tui.pluginCommands.map((c) => c.name.trim().replace(/^\/+/, '').toLowerCase()).filter(Boolean);
      const ownKeys = [...tui.slashMap].filter(([, { name }]) => hasCommand(reach, name)).map(([key]) => key);
      const allKeys = [...new Set([...ownKeys, ...pluginNames])];
      const pool = partial.length === 0 ? [...new Set([...coreNames, ...pluginNames])] : allKeys;
      const hits = pool.filter((k) => k.startsWith(partial));
      if (hits.length === 1) {
        const nextBefore = `/${hits[0]!} `;
        tui.composer.setValue(`${nextBefore}${after}`, nextBefore.length);
        renderNow();
      } else if (hits.length > 1) {
        setTransientStatus(`Commands: ${hits.slice(0, 6).map((h) => `/${h}`).join(' ')}`);
      }
    }
  };

  const applyLateOscReply = (reply: OscReplyEvent): void => {
    if (tui.closed) return;
    const prev = tui.probedPalette;
    const nextBg = reply.kind === 'bg' ? reply.hex : prev?.background;
    const nextFg = reply.kind === 'fg' ? reply.hex : prev?.foreground;
    const nextAnsi = {
      ...(prev?.ansi ?? {}),
      ...(reply.kind === 'ansi' && reply.ansiIndex !== undefined ? { [reply.ansiIndex]: reply.hex } : {}),
    };
    if (!nextBg && !nextFg && Object.keys(nextAnsi).length === 0) {
      return;
    }
    tui.probedPalette = {
      mode: nextBg !== undefined ? classifyLuminance(nextBg) : (prev?.mode ?? 'dark'),
      ...(nextBg ? { background: nextBg } : {}),
      ...(nextFg ? { foreground: nextFg } : {}),
      ansi: nextAnsi,
    };
    rebuildTranscriptLines(tui);
    renderNow();
  };

  const triggerPaletteProbe = (): void => {
    if (tui.closed || tui.paletteProbeRunning) return;
    if (process.env['TERM'] === 'dumb') return;
    if (!process.stdout.isTTY && !deps.subscribeStdin) return;
    tui.paletteProbeRunning = true;
    void probeTerminalPalette({
      write: tui.writeStdout,
      subscribeInput: (listener) => {
        tui.paletteProbeListener = listener;
        return () => {
          if (tui.paletteProbeListener === listener) tui.paletteProbeListener = null;
        };
      },
      onPassthrough: (text) => feedDecoded(text),
      timeoutMs: deps.paletteProbeTimeoutMs,
      pasteState: tui.pasteTrackerState,
    }).then((pal) => {
      tui.paletteProbeRunning = false;
      if (tui.closed) return;
      const prev = tui.probedPalette;
      const nextBg = pal.background ?? prev?.background;
      const nextFg = pal.foreground ?? prev?.foreground;
      const nextAnsi = { ...(prev?.ansi ?? {}), ...pal.ansi };
      if (!nextBg && !nextFg && Object.keys(nextAnsi).length === 0) {
        return;
      }
      tui.probedPalette = {
        mode: nextBg !== undefined ? classifyLuminance(nextBg) : (prev?.mode ?? 'dark'),
        ...(nextBg ? { background: nextBg } : {}),
        ...(nextFg ? { foreground: nextFg } : {}),
        ansi: nextAnsi,
      };
      rebuildTranscriptLines(tui);
      renderNow();
    }).catch(() => {
      tui.paletteProbeRunning = false;
    });
  };

  /** Everything again, also what was kept of it. */
  const drawAnew = (): void => {
    // The rows have other numbers on a window of another width, so other text would be marked.
    tui.selection.clear();
    tui.kbSelCursor = null;
    redrawStreamedReply(tui);
    rebuildTranscriptLines(tui);
    tui.compositor.invalidate();
    renderNow();
  };

  /** To be asked before the first picture, which covers the place. What is on the screen when the answers come is drawn anew. */
  const askHowSignsAreDrawn = (): void => {
    if (process.env['TERM'] === 'dumb') return;
    if (!process.stdout.isTTY && !deps.subscribeStdin) return;
    const { cols, rows } = tui.getSize();
    if (cols < SAMPLE_COLUMNS || rows < SAMPLE_ROW) return;
    const answers = new SignColumnAnswers();
    tui.decoder.onSampleDrawn = (column) => {
      if (answers.take(column) && !tui.closed) drawAnew();
    };
    tui.writeStdout(askSignColumns());
  };

  let autonomyApplySeq = 0;
  const applyAutonomyLevel = async (nextLvl: AutonomyLevel, isGeneral = false): Promise<void> => {
    const seq = ++autonomyApplySeq;
    const hostGen = tui.hostGen;
    const switchGen = tui.sessionSwitchGen;
    const targetSessionId = tui.activeSessionId;
    const prevAutonomy = tui.explicitAutonomyOverride;
    const prevMode = tui.activeModeOverride;
    // The settings leave a chat alone that has a level of its own.
    const staysOwn = isGeneral && hasOwnLevel(tui);
    try {
      const setRes = await tui.client.call<DecisionModelState & LevelPicked & { level?: string; permissionMode?: PermissionMode }>(
        'autonomy.set', { level: nextLvl, ...(isGeneral ? {} : { sessionId: targetSessionId }) },
      );
      if (tui.closed || tui.hostGen !== hostGen || autonomyApplySeq !== seq) return;
      const appliedLvl = (setRes?.level ? parseAutonomyLevel(setRes.level) : null) ?? nextLvl;
      const appliedMode = setRes?.permissionMode ?? autonomyLevelToPermissionMode(appliedLvl);
      if (!staysOwn && tui.sessionSwitchGen === switchGen && tui.activeSessionId === targetSessionId) {
        if (prevMode !== undefined) {
          tui.activeModeOverride = appliedMode;
          deps.onModeOverrideChanged?.(appliedMode);
        }
        tui.explicitAutonomyOverride = appliedLvl;
        deps.onAutonomyLevelChanged?.(appliedLvl);
      }
      if (!staysOwn && tui.activeSessionId === targetSessionId && typeof setRes?.fallbackActive === 'boolean') {
        tui.decisionModel = { ...setRes, level: appliedLvl };
      } else {
        refreshAutonomyFallback();
      }
      syncSpinner();
      const clampedNote = appliedLvl !== nextLvl ? `. The rules of your organization don't allow ${nextLvl}` : '';
      const what = staysOwn ? 'Autonomy of the other chats' : ofThisChat('Autonomy', setRes);
      setTransientStatus(`${what} is ${appliedLvl} now${clampedNote}${heldLevelText(appliedLvl, setRes)}`);
    } catch (err) {
      if (!tui.closed && tui.hostGen === hostGen && autonomyApplySeq === seq) {
        tui.explicitAutonomyOverride = prevAutonomy;
        deps.onAutonomyLevelChanged?.(prevAutonomy);
        if (tui.sessionSwitchGen === switchGen && tui.activeSessionId === targetSessionId) {
          tui.activeModeOverride = prevMode;
          deps.onModeOverrideChanged?.(prevMode);
        }
        syncSpinner();
        renderNow();
      }
      throw err;
    }
  };

  let isClosing = (): void => {};
  const untilClosed = new Promise<void>((resolve) => { isClosing = resolve; });
  const screenHooks = {
    untilClosed,
    setSessionId: (id: string) => {
      tui.sessionSwitchGen += 1;
      tui.modalGen += 1;
      if (id !== tui.activeSessionId) {
        putCardAway(tui);
        keepSessionView(tui);
        leaveSecretField(tui);
      }
      tui.openedCardId = tui.leftCardId = undefined;
      tui.activeSessionId = id;
      refreshCanAnswer(tui, { renderNow });
      tui.openedFrom.length = 0;
      if (isSessionScopedWorkspaceModal(tui.activeWorkspaceModal)) {
        tui.activeWorkspaceModal = null;
        tui.modal = null;
        if (tui.modalResolve) {
          const prev = tui.modalResolve;
          tui.modalResolve = null;
          prev(null);
        }
      }
      tui.activeModeOverride = undefined;
      tui.explicitAutonomyOverride = undefined;
      refreshAutonomyFallback();
      refreshGit();
      tui.pendingYoloConfirmUntil = 0;
      tui.keybindings.cancelLeader();
      tui.resolvingApprovalIds.clear();
      tui.shownApprovalId = undefined;
      tui.shownApprovalAt = 0;
      tui.pendingApprovalScopeConfirm = null;
      tui.approvalPasteGuard.timestamps = [];
      tui.approvalPasteGuard.suspended = false;
      tui.approvalPasteGuard.hintShown = false;
      tui.pendingYoloConfirmUntil = 0;
      deps.onSessionChanged?.(id);
      tui.workTreeFocus.leaveFocus();
      tui.selection.clear();
      tui.kbSelCursor = null;
      resetMidStreamBuffers(tui);
      hydrateSessionFolds(tui, id);
      hydrateSessionTranscript(tui);
      restoreSessionView(tui);
      tui.assistant.beginAtUnread(tui);
      syncSpinner();
      renderNow();
    },
    getThemeId: () => tui.themeId,
    getTheme: () => getTuiTheme(tui),
    setThemeId: (id: string) => {
      tui.themeId = id;
      if (id === 'auto' || id === 'system') {
        triggerPaletteProbe();
      }
      rebuildTranscriptLines(tui);
      renderNow();
    },
    setModeOverride: (m: PermissionMode | undefined) => {
      tui.activeModeOverride = m;
      tui.explicitAutonomyOverride = m ? permissionModeToAutonomyLevel(m) : undefined;
      deps.onModeOverrideChanged?.(m);
      deps.onAutonomyLevelChanged?.(tui.explicitAutonomyOverride);
      renderNow();
    },
    setAutonomyLevel: (lvl: AutonomyLevel, m?: PermissionMode) => {
      tui.explicitAutonomyOverride = lvl;
      deps.onAutonomyLevelChanged?.(lvl);
      if (tui.activeModeOverride !== undefined && m) {
        tui.activeModeOverride = m;
        deps.onModeOverrideChanged?.(m);
      }
      renderNow();
    },
    getAgentPaneOpen: () => tui.fleetPaneOpen,
    setAgentPaneOpen: (v: boolean) => {
      tui.fleetPaneOpen = v;
      renderNow();
    },
    clearTranscript: () => {
      tui.workTreeFocus.leaveFocus();
      tui.selection.clear();
      tui.kbSelCursor = null;
      tui.transcriptBlocks.length = 0;
      tui.transcriptLines.length = 0;
      // A reply still being written is what comes next, so it stays.
      if (tui.replyId !== null) tui.shownMessages.delete(tui.replyId);
      resetMidStreamBuffers(tui);
      tui.compositor.scrollToBottom();
      showPluginQuestion(tui);
      renderNow();
    },
    openPalette: async () => {
      await openCommandPalette();
    },
    openWorkspaceModal: async (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => {
      await openWorkspaceModal(kind, opts);
    },
    confirmAction: async (title: string, detail?: string): Promise<boolean> => {
      const choice = await openModalPicker({
        title,
        // What is typed is looked for in the ids too, so that `y` and `n` find their answer first.
        items: [
          { id: 'no', label: "Don't do it", category: 'No', ...(detail ? { detail } : {}) },
          { id: 'yes', label: 'Do it this once', category: 'Yes', ...(detail ? { detail } : {}) },
        ],
      });
      return choice?.id === 'yes';
    },
    getApprovalShownAt: (approvalId: string): number =>
      tui.shownApprovalId === approvalId ? tui.shownApprovalAt : 0,
    getVisibleApprovalId: (): string | undefined =>
      pluginQuestions(tui).length === 0 ? tui.compositor.getLastFrame()?.visibleApprovalId : undefined,
    getCard: (): ApprovalRecord | undefined => shownCard(tui),
    refreshTools: async (): Promise<void> => {
      const hostGen = tui.hostGen;
      const res = await tui.client.call<{ tools?: unknown[] }>('tools.list', { sessionId: tui.activeSessionId }).catch(() => null);
      if (tui.closed || tui.hostGen !== hostGen) return;
      if (Array.isArray(res?.tools)) {
        tui.toolCount = res.tools.length;
      }
      await refreshPluginCommands();
      if (!tui.closed && tui.hostGen === hostGen) {
        renderNow();
      }
    },
    resetHostState: (): void => {
      // Bump all host/modal/session generations so in-flight Host A async callbacks cannot clobber Host B.
      tui.hostGen += 1;
      tui.modalGen += 1;
      tui.sessionSwitchGen += 1;
      subscriptionAuthSeq += 1;
      tui.keybindings.cancelLeader();
      stopSubscriptionPoll();
      // Close any active modal locally without sending Host A's OAuth cancellations to Host B.
      const pendingModalResolver = tui.modalResolve;
      tui.activeWorkspaceModal = null;
      tui.modal = null;
      tui.modalResolve = null;
      pendingModalResolver?.(null);
      tui.programAccounts.clear();
      tui.dateReminders.clear();
      tui.assistant.clear();
      tui.openBrowsers.clear();
      tui.openedCardId = tui.leftCardId = undefined;
      tui.resolvingApprovalIds.clear();
      tui.shownApprovalId = undefined;
      tui.shownApprovalAt = 0;
      tui.pendingApprovalScopeConfirm = null;
      tui.approvalPasteGuard.timestamps = [];
      tui.approvalPasteGuard.suspended = false;
      tui.approvalPasteGuard.hintShown = false;
      tui.pendingYoloConfirmUntil = 0;
      // Clear host-scoped prompts, plugin slash completions, overrides, and live streaming state.
      tui.shownPluginQuestion = undefined;
      tui.isPluginAnswerOnTheWay = false;
      tui.pluginCommands = [];
      tui.activeModeOverride = undefined;
      tui.explicitAutonomyOverride = undefined;
      tui.workTreeFocus.leaveFocus();
      tui.selection.clear();
      tui.kbSelCursor = null;
      resetMidStreamBuffers(tui);
      tui.agentRuns.clear();
      tui.openedFrom.length = 0;
      syncSpinner();
      refreshAutonomyFallback();
      refreshCanAnswer(tui, { renderNow });
      refreshGit();
      followCommits();
      renderNow();
    },
    exitTui: () => {
      tui.finishLoop?.();
    },
  };

  /** A line for the chat on screen. */
  const newLine = (): EnteredLine => ({ sessionId: tui.activeSessionId, modeOverride: tui.activeModeOverride });

  /** Shows a command typed with `!` in the chat it was entered in, while it runs and when it has ended. */
  const commandViewFor = (line: EnteredLine, hasBegun: () => void): CommandView => {
    let refresh: ReturnType<typeof setTimeout> | undefined;
    let waitMs = COMMAND_REFRESH_MS;
    const show = (): void => {
      refresh = undefined;
      if (tui.closed || line.sessionId !== tui.activeSessionId) return;
      const from = performance.now();
      showRunningCommand(tui);
      // What takes longer to draw is drawn less often.
      waitMs = Math.max(COMMAND_REFRESH_MS, 10 * (performance.now() - from));
      scheduleRender('frame');
    };
    return {
      onStart: (running) => {
        tui.typedCommands.set(line.sessionId, running);
        if (tui.closed) running.stop();
        hasBegun();
        show();
        syncSpinner();
      },
      onOutput: () => { refresh ??= setTimeout(show, waitMs); },
      onEnd: (running, note) => {
        clearTimeout(refresh);
        tui.typedCommands.delete(line.sessionId);
        showEndedCommand(tui, line.sessionId, running, note);
        if (tui.closed) return;
        syncSpinner();
        renderNow();
      },
    };
  };

  /** What a line does to the screen and to its chat, which need not be the one on screen when its turn comes. */
  const hooksFor = (line: EnteredLine, hasBegun = (): void => {}): Parameters<FullScreenTuiDeps['executeLine']>[1] => {
    const isOnScreen = (): boolean => line.sessionId === tui.activeSessionId;
    const write = (text: string, isError: boolean): void => {
      showNote(tui, text, isError, undefined, line.sessionId);
      renderNow();
    };
    return {
      ...screenHooks,
      out: (s) => write(s, false),
      errOut: (s) => write(s, true),
      messageHooks: messageHooksFor(line),
      sayingItself: async (change) => {
        tui.sayingItself += 1;
        try {
          return await change();
        } finally {
          tui.sayingItself -= 1;
        }
      },
      holdMessage: (message) => {
        const draft = draftOfSent(message);
        // What is entered behind this line goes out after the message.
        const waiting = tui.entered.findIndex(({ isQueued }) => !isQueued);
        followMessage(line, draft, waiting < 0 ? tui.entered.length : waiting);
        return messageHooksFor(line, draft);
      },
      commandView: commandViewFor(line, hasBegun),
      getSessionId: () => line.sessionId,
      setSessionId: (id) => {
        tui.lines.moveTo(line, id);
        for (const { line: other, sessionId } of tui.entered) {
          if (other.sessionId !== sessionId) noteEntered(tui, other, { sessionId: other.sessionId });
        }
        screenHooks.setSessionId(id);
      },
      getModeOverride: () => (isOnScreen() ? tui.activeModeOverride : line.modeOverride),
      setModeOverride: (mode) => {
        line.modeOverride = mode;
        if (isOnScreen()) screenHooks.setModeOverride(mode);
      },
      setAutonomyLevel: (level, mode) => { if (isOnScreen()) screenHooks.setAutonomyLevel(level, mode); },
      clearTranscript: () => { if (isOnScreen()) screenHooks.clearTranscript(); },
    };
  };

  const executeSlashLine = (text: string): Promise<void> => {
    const line = newLine();
    return tui.lines.add(line, () => deps.executeLine(text, hooksFor(line)));
  };

  const openBlockActionsModal = async (): Promise<void> => {
    const blocks = extractTranscriptActionBlocks(tui.transcriptBlocks);
    if (blocks.length === 0) {
      setTransientStatus('There is no reply in this chat yet');
      return;
    }
    const pickedBlock = await openModalPicker({
      title: 'Copy, Save or Bookmark',
      items: blocks.map((b) => ({
        id: b.id,
        label: b.label,
        category: b.kind === 'code' ? 'Code' : 'Text',
        detail: `${b.content.length.toLocaleString()} characters`,
      })),
      placeholder: 'Search the replies and pieces of code…',
    });
    if (!pickedBlock) return;
    const target = blocks.find((b) => b.id === pickedBlock.id);
    if (!target) return;
    const action = await openModalPicker({
      title: firstChars(target.label, 48),
      items: [
        { id: 'copy', label: 'Copy it', category: 'Action' },
        { id: 'save', label: `Save it as a file (.${target.ext})`, category: 'Action' },
        { id: 'bookmark', label: 'Bookmark it, or take the bookmark away', category: 'Action' },
      ],
    });
    if (!action) return;
    if (action.id === 'copy') {
      const outcome = await copyToClipboard(target.content, { writeTerminal: tui.writeStdout, cwd: tui.cwd });
      setTransientStatus(formatCopyReceipt(outcome, target.content.length));
    } else if (action.id === 'save') {
      const outPath = tui.bookmarks.saveToFile(target.content, target.ext);
      setTransientStatus(`Saved as ${outPath}`);
    } else if (action.id === 'bookmark') {
      const res = tui.bookmarks.toggle(target.id, target.label);
      if (res.bookmarked) tui.bookmarks.saveToFile(target.content, target.ext, target.id);
      setTransientStatus(res.bookmarked ? 'It is among your bookmarks now' : 'It is no longer among your bookmarks');
    }
  };

  const openCommandPalette = async (): Promise<void> => {
    const modalCoveredCommands = new Set([
      'settings', 'autonomy', 'model', 'models', 'providers', 'driver', 'drivers', 'mode', 'effort',
      'permissions', 'rules', 'exposure',
      'diff', 'changes', 'context', 'bookmarks', 'mcp', 'sessions', 'theme', 'themes',
      'modules', 'setup', 'onboarding', 'usage', 'cluster', 'help', 'menu', 'palette', 'queue', 'fleet',
    ]);
    const reach = tui.client.getState();
    const { rights } = reach;
    const { assistant } = tui;
    const items: PickerItem[] = [
      ...(opensHere(reach, tui.deps.sshActive === true, 'assistant') ? [
        { id: '__modal:assistant', label: assistant.name, category: 'Screen', detail: assistant.chatId === undefined ? 'The assistant: one lasting chat with an agent that also works between your messages' : 'The chat of your assistant' },
        ...(assistant.chatId === undefined ? [] : [
          { id: '__modal:assistant-list', label: `List of ${assistant.name}`, category: 'Screen', detail: 'What your assistant has an eye on: add, change, done, let go' },
          { id: '__modal:assistant-settings', label: `Customize ${assistant.name}`, category: 'Screen', detail: 'Your assistant: its look, how it talks, what it looks at, its briefing and its channels' },
          assistant.state?.settings.isPaused
            ? { id: '__modal:assistant-pause', label: `Let ${assistant.name} Work by Itself`, category: 'Screen', detail: 'Your assistant is paused and only answers in its chat' }
            : { id: '__modal:assistant-pause', label: `Pause ${assistant.name}`, category: 'Screen', detail: 'Your assistant answers in its chat then and does nothing by itself' },
        ]),
      ] : []),
      { id: '__modal:settings', label: 'Settings (/settings)', category: 'Screen', detail: rights ? 'The settings of this chat, and the looks of this window' : 'Autonomy, models, looks, memory, measurements and all the rest' },
      { id: '__modal:autonomy', label: 'Autonomy Slider (/autonomy)', category: 'Screen', detail: AUTONOMY_LEVELS.join(' · ') },
      { id: '__modal:model', label: 'Models (/model)', category: 'Screen', detail: 'Choose the model that answers, with prices and how much it can read at once' },
      { id: '__modal:providers', label: 'Providers (/providers)', category: 'Screen', detail: 'Add keys and sign in to those whose models you use' },
      { id: '__modal:driver', label: 'Programs (/drivers)', category: 'Screen', detail: 'Who answers in this chat: GoodVibes, Claude Code, Codex, OpenCode and others' },
      { id: '__modal:program-accounts', label: 'Accounts of Other Programs', category: 'Screen', detail: 'Claude Code, Codex and the other programs: their settings, variables and models' },
      { id: '__modal:permissions', label: 'Permissions (/permissions)', category: 'Screen', detail: 'What is allowed or refused without asking, and what never runs' },
      { id: '__modal:mode', label: 'Permission Mode (/mode)', category: 'Screen', detail: PERMISSION_MODES.join(' · ') },
      { id: '__modal:effort', label: 'Reasoning Effort (/effort)', category: 'Screen', detail: REASONING_CHOICES.join(' · ') },
      { id: '__modal:context', label: 'What the Model Reads (/context)', category: 'Screen', detail: 'How much of the model\'s window this chat takes, and what takes it' },
      { id: '__modal:usage', label: 'Usage (/usage)', category: 'Screen', detail: 'Tokens and cost over time, by program, model, project and conversation' },
      { id: '__modal:compaction', label: 'Shortened Before', category: 'Screen', detail: 'When this chat was shortened, by how much, and how to take that back' },
      { id: '__modal:diff', label: 'Changes (/diff)', category: 'Screen', detail: 'What was changed in the project and in this chat, with your remarks' },
      { id: '__modal:blocks', label: 'Copy, Save or Bookmark', category: 'Screen', detail: 'Any reply or piece of code of this chat' },
      { id: '__modal:bookmarks', label: 'Bookmarks (/bookmarks)', category: 'Screen', detail: 'The replies and pieces of code you saved' },
      { id: '__modal:forges', label: 'Pull Requests and Issues', category: 'Screen', detail: 'At GitHub, GitLab, Forgejo, Bitbucket and Azure DevOps: read, review and open them' },
      { id: '__modal:watched-checks', label: 'Watched Checks', category: 'Screen', detail: 'Branches whose checks GoodVibes watches: add one, look now, stop watching' },
      { id: '__modal:jira', label: 'Issues on Jira', category: 'Screen', detail: 'Your open issues, a search through all of them, and new ones of any type' },
      { id: '__modal:linear', label: 'Issues on Linear', category: 'Screen', detail: 'The issues of all teams or of one, and new ones' },
      { id: '__modal:board', label: 'Board', category: 'Screen', detail: 'What is to be done, being done and finished: put work on it, move it, sort in new things' },
      { id: '__modal:proposals', label: 'Proposed Skills', category: 'Screen', detail: 'What GoodVibes would like to remember as a skill: read it, take it or turn it down' },
      { id: '__modal:triggers', label: 'Triggers', category: 'Screen', detail: 'What starts by itself when something happens: make new ones, see and stop what runs, and what it did' },
      { id: '__modal:mail', label: 'Mail', category: 'Screen', detail: 'Read, answer and write mail, open or save the files that came with it, connect mailboxes' },
      { id: '__modal:calendar', label: 'Calendar', category: 'Screen', detail: 'Your events by days: add and change them, answer invitations, connect other calendars' },
      { id: '__modal:dates', label: DATES_ENTRY, category: 'Screen', detail: 'Birthdays and other dates GoodVibes reminds you of, the gifts for them, and your plans' },
      { id: '__modal:check-ins', label: 'Check-ins', category: 'Screen', detail: 'A journal of your days: write down how you are, read what you wrote before' },
      { id: '__modal:saved-links', label: 'Saved Links', category: 'Screen', detail: 'Web pages you or the agent saved, the bookmarks of the web app: find, open and add them' },
      { id: '__modal:about-you', label: 'About You', category: 'Screen', detail: 'Your name, email address and time zone, and the notes about you' },
      { id: '__modal:profile', label: 'Profile', category: 'Screen', detail: 'Your name and links, a calendar of the tokens you used, your streaks and the plugins used most' },
      { id: '__modal:home', label: 'Home Assistant', category: 'Screen', detail: 'The devices in your home by their rooms, with switches' },
      { id: '__modal:purchases', label: 'Purchases', category: 'Screen', detail: 'What the agent buys: confirm, decline or cancel it, and see what became of it, with your cards, shipping addresses and limits for shops' },
      { id: '__modal:mcp', label: 'MCP Servers (/mcp)', category: 'Screen', detail: 'Servers that bring tools along: add, change and remove them, and sign in' },
      { id: '__modal:sessions', label: 'Chats (/sessions)', category: 'Screen', detail: 'Open another chat, or begin a new one' },
      { id: '__modal:projects', label: 'Projects', category: 'Screen', detail: 'The folders you work in: begin a chat in one, add one, take one off the list' },
      { id: '__modal:chat-handover', label: 'Move or Save a Chat', category: 'Screen', detail: 'Move it to GoodVibes on another computer, save it as a file, or take in one from a file' },
      { id: '__modal:rooms', label: 'Rooms', category: 'Screen', detail: 'Ask several agents in one conversation, each by its name' },
      { id: '__modal:import', label: 'Import Conversations', category: 'Screen', detail: 'Go on in a conversation of Claude Code, Codex, OpenCode, Muse or an ACP agent' },
      { id: '__modal:theme', label: 'Themes (/theme)', category: 'Screen', detail: 'The colors of this app, seen while you choose' },
      { id: '__modal:modules', label: 'Modules (/modules)', category: 'Screen', detail: 'Switch parts of GoodVibes on and off' },
      { id: '__modal:plugins', label: 'Plugins (/plugins)', category: 'Screen', detail: 'See your plugins, stop and load them, and set their trust' },
      { id: '__modal:panels', label: 'Pages of Plugins (/panels)', category: 'Screen', detail: 'What your plugins show, with the actions they offer' },
      { id: '__modal:hosts', label: 'Hosts (/hosts)', category: 'Screen', detail: 'The computers GoodVibes runs on: go to another one, add, change or remove one' },
      { id: '__modal:cluster', label: 'Your Machines (/cluster)', category: 'Screen', detail: 'A group of your machines that work together: let one in, connect it, take it out' },
      { id: '__modal:remote', label: 'Remote Access', category: 'Screen', detail: 'Use this computer from a phone or another one: pair it, go through a relay, see passkeys and access keys' },
      { id: '__modal:tailscale', label: 'Tailscale', category: 'Screen', detail: 'Open GoodVibes to the devices of your Tailscale network, see what is open to them, and close it' },
      { id: '__modal:cloudflare', label: 'Cloudflare', category: 'Screen', detail: 'Reach GoodVibes under a name of your own domain: set it up, open and close the tunnel, and switch it off' },
      { id: '__modal:linked', label: 'Linked Computers', category: 'Screen', detail: 'Other computers with GoodVibes that chats can move to: link one, enter its token, end a link' },
      { id: '__modal:measurements', label: 'Measurements', category: 'Screen', detail: 'Send how long replies and tools took to a program of yours, save it as a file, or add use that GoodVibes did not see' },
      { id: '__modal:diagnostics', label: 'Diagnostics', category: 'Screen', detail: 'How GoodVibes does: its version, its database, modules that did not start, and unexpected errors' },
      { id: '__modal:keys', label: 'Keys and Passwords', category: 'Screen', detail: 'What GoodVibes keeps encrypted: see the names, store one, replace or delete it' },
      { id: '__modal:speech', label: 'Speech Services', category: 'Screen', detail: 'What listens, writes down, answers and speaks: enter a key, add your own server, choose the models and the voice' },
      { id: '__modal:fleet', label: 'Fleet (/fleet)', category: 'Screen', detail: 'The agents at work: open the chat of one, pause or stop it, tell it something, start another one' },
      { id: '__modal:queue', label: 'Waiting to Be Sent (/queue)', category: 'Screen', detail: 'The messages of this chat that go out when the reply has ended: change or remove them' },
      { id: '__modal:outbox', label: 'Cut Off or Not Delivered', category: 'Screen', detail: 'Replies, messages and notifications that a restart cut off or that failed at every try' },
      ...(tui.client.getState().copiedHome ? [{ id: '__modal:copied-home', label: COPIED_HOME_ENTRY, category: 'Screen', detail: COPIED_HOME_ABOUT }] : []),
      { id: '__modal:setup', label: 'Setup (/setup)', category: 'Screen', detail: 'Go through what matters at first: model, sign-in, channels, autonomy and more' },
      { id: '__modal:shortcuts', label: 'Keys (/help)', category: 'Help', detail: 'Every key and what it does' },
      ...tui.commands
        .filter((c) => !modalCoveredCommands.has(c.name))
        .map((c) => ({
          id: `cmd:${c.name}`,
          label: `/${c.name}`,
          category: c.category,
          detail: c.summary,
        })),
    ];

    const isOwnAgent = getActiveSession(tui).driverId === 'native';
    const picked = await openModalPicker({
      title: 'Search and Actions',
      items: items.filter(({ id }) => hasMenuRow(reach, id, isOwnAgent)),
      placeholder: 'Search screens and /commands…',
    });
    if (!picked) return;

    if (picked.id === '__modal:shortcuts') { openShortcutsModal(); return; }
    if (picked.id === '__modal:assistant') { await openWorkspaceModal('assistant'); return; }
    if (picked.id === '__modal:assistant-list') { await openWorkspaceModal('assistant-list'); return; }
    if (picked.id === '__modal:assistant-settings') { await openWorkspaceModal('assistant-settings'); return; }
    if (picked.id === '__modal:watched-checks') { await openWorkspaceModal('watched-checks'); return; }
    if (picked.id === '__modal:assistant-pause') { await pauseAssistant(tui, actions); return; }
    if (picked.id === '__modal:settings') { await openWorkspaceModal('settings'); return; }
    if (picked.id === '__modal:autonomy') { await openWorkspaceModal('autonomy'); return; }
    if (picked.id === '__modal:theme') { await openWorkspaceModal('theme'); return; }
    if (picked.id === '__modal:sessions') { await openWorkspaceModal('sessions'); return; }
    if (picked.id === '__modal:chat-handover') { await openWorkspaceModal('chat-handover'); return; }
    if (picked.id === '__modal:rooms') { await openWorkspaceModal('rooms'); return; }
    if (picked.id === '__modal:projects') { await openWorkspaceModal('projects'); return; }
    if (picked.id === '__modal:import') { await openWorkspaceModal('import'); return; }
    if (picked.id === '__modal:modules') { await openWorkspaceModal('modules'); return; }
    if (picked.id === '__modal:plugins') { await openWorkspaceModal('plugins'); return; }
    if (picked.id === '__modal:panels') { await openWorkspaceModal('panels'); return; }
    if (picked.id === '__modal:hosts') { await openWorkspaceModal('hosts'); return; }
    if (picked.id === '__modal:cluster') { await openWorkspaceModal('cluster'); return; }
    if (picked.id === '__modal:remote') { await openWorkspaceModal('remote'); return; }
    if (picked.id === '__modal:linked') { await openWorkspaceModal('linked'); return; }
    if (picked.id === '__modal:tailscale') { await openWorkspaceModal('tailscale'); return; }
    if (picked.id === '__modal:cloudflare') { await openWorkspaceModal('cloudflare'); return; }
    if (picked.id === '__modal:measurements') { await openWorkspaceModal('measurements'); return; }
    if (picked.id === '__modal:diagnostics') { await openWorkspaceModal('diagnostics'); return; }
    if (picked.id === '__modal:outbox') { await openWorkspaceModal('outbox'); return; }
    if (picked.id === '__modal:copied-home') { await openWorkspaceModal('copied-home'); return; }
    if (picked.id === '__modal:speech') { await openWorkspaceModal('speech'); return; }
    if (picked.id === '__modal:keys') { await openWorkspaceModal('keys'); return; }
    if (picked.id === '__modal:forges') { await openWorkspaceModal('forges'); return; }
    if (picked.id === '__modal:jira') { await openWorkspaceModal('jira'); return; }
    if (picked.id === '__modal:linear') { await openWorkspaceModal('linear'); return; }
    if (picked.id === '__modal:board') { await openWorkspaceModal('board'); return; }
    if (picked.id === '__modal:proposals') { await openWorkspaceModal('proposals'); return; }
    if (picked.id === '__modal:triggers') { await openWorkspaceModal('triggers'); return; }
    if (picked.id === '__modal:context') { await openWorkspaceModal('context'); return; }
    if (picked.id === '__modal:mail') { await openWorkspaceModal('mail'); return; }
    if (picked.id === '__modal:calendar') { await openWorkspaceModal('calendar'); return; }
    if (picked.id === '__modal:dates') { await openWorkspaceModal('dates'); return; }
    if (picked.id === '__modal:check-ins') { await openWorkspaceModal('check-ins'); return; }
    if (picked.id === '__modal:saved-links') { await openWorkspaceModal('saved-links'); return; }
    if (picked.id === '__modal:about-you') { await openWorkspaceModal('about-you'); return; }
    if (picked.id === '__modal:profile') { await openWorkspaceModal('profile'); return; }
    if (picked.id === '__modal:home') { await openWorkspaceModal('home'); return; }
    if (picked.id === '__modal:purchases') { await openWorkspaceModal('purchases'); return; }
    if (picked.id === '__modal:usage') { await openWorkspaceModal('usage'); return; }
    if (picked.id === '__modal:compaction') { await openWorkspaceModal('compaction'); return; }
    if (picked.id === '__modal:bookmarks') { await openWorkspaceModal('bookmarks'); return; }
    if (picked.id === '__modal:mcp') { await openWorkspaceModal('mcp'); return; }
    if (picked.id === '__modal:setup') { await openWorkspaceModal('setup'); return; }
    if (picked.id === '__modal:model') { await openWorkspaceModal('model'); return; }
    if (picked.id === '__modal:providers') { await openWorkspaceModal('providers'); return; }
    if (picked.id === '__modal:program-accounts') { await openWorkspaceModal('program-accounts'); return; }
    if (picked.id === '__modal:permissions') { await openWorkspaceModal('permissions'); return; }
    if (picked.id === '__modal:diff') { await openWorkspaceModal('changes'); return; }
    if (picked.id === '__modal:blocks') { await openBlockActionsModal(); return; }

    if (picked.id === '__modal:driver') {
      await openWorkspaceModal('drivers');
      return;
    }
    if (picked.id === '__modal:mode') {
      const hostGen = tui.hostGen;
      const modePicked = await openModalPicker({
        title: 'Permission Mode',
        items: PERMISSION_MODES.map((m) => ({
          id: m,
          label: m,
          category: 'Mode',
          detail: PERMISSION_MODE_MEANINGS[m],
        })),
      });
      if (tui.closed || tui.hostGen !== hostGen) return;
      if (modePicked) {
        const nextMode = modePicked.id as PermissionMode;
        if (nextMode === 'yolo') {
          const confirm = await openModalPicker({
            title: YOLO_QUESTION,
            items: [
              { id: 'cancel', label: 'Leave the mode as it is', category: 'Safe' },
              { id: 'confirm', label: 'Switch YOLO! on', category: 'Confirm' },
            ],
          });
          if (tui.closed || tui.hostGen !== hostGen) return;
          if (!confirm || confirm.id !== 'confirm') {
            setTransientStatus('The permission mode stays as it was');
            return;
          }
        }
        const modeSeq = ++autonomyApplySeq;
        const switchGen = tui.sessionSwitchGen;
        const targetSessionId = tui.activeSessionId;
        try {
          const modeRes = await tui.client.call<LevelPicked & { mode?: PermissionMode } | null>('permissions.setMode', { mode: nextMode, sessionId: targetSessionId });
          if (tui.closed || tui.hostGen !== hostGen || autonomyApplySeq !== modeSeq) return;
          const appliedMode: PermissionMode = modeRes?.mode ?? nextMode;
          const mappedAutonomy = permissionModeToAutonomyLevel(appliedMode);
          if (tui.sessionSwitchGen === switchGen && tui.activeSessionId === targetSessionId) {
            if (tui.activeModeOverride !== undefined) {
              tui.activeModeOverride = appliedMode;
              deps.onModeOverrideChanged?.(appliedMode);
            }
            tui.explicitAutonomyOverride = mappedAutonomy;
            deps.onAutonomyLevelChanged?.(mappedAutonomy);
          }
          const clampedNote = appliedMode !== nextMode ? `. The rules of your organization don't allow ${nextMode}` : '';
          setTransientStatus(`${ofThisChat('Permission mode', modeRes)}: ${appliedMode}${clampedNote}${heldLevelText(mappedAutonomy, modeRes)}`);
        } catch (err) {
          if (!tui.closed && tui.hostGen === hostGen && autonomyApplySeq === modeSeq) {
            setTransientStatus(whyNotDone('The permission mode stays as it was', err));
          }
        }
      }
      return;
    }
    if (picked.id === '__modal:effort') { await pickEffort(); return; }
    if (picked.id === '__modal:fleet') { await openWorkspaceModal('fleet'); return; }
    if (picked.id === '__modal:queue') { await openWorkspaceModal('queue'); return; }
    if (picked.id.startsWith('cmd:')) {
      const cmdName = picked.id.slice(4);
      if (PARAMETERIZED_SLASH_COMMANDS.has(cmdName)) {
        tui.composer.setValue(`/${cmdName} `);
        renderNow();
      } else {
        void executeSlashLine(`/${cmdName}`)
          .catch((err) => {
            if (tui.closed) return;
            showNote(tui, failureText(err), true);
            renderNow();
          });
      }
    }
  };

  const typedHistory = new TypedHistory(tui.liveHistory, tui.dataDir, tui.slashMap);

  const openHistorySearch = async (): Promise<void> => {
    const prompts = [...tui.liveHistory];
    const picked = await openModalPicker({
      title: 'What You Wrote Before',
      ...promptsToPick(prompts),
      placeholder: 'Search what you wrote',
    });
    const prompt = picked && prompts[Number(picked.id)];
    if (prompt) {
      tui.composer.setEarlier(prompt);
      if (tui.composer.namesLostFiles()) setTransientStatus(FILES_NOT_KEPT);
      renderNow();
    }
  };

  const ignoreSigintWhileSuspended = (): void => {};

  const suspendTtyForChild = (fn: () => void): void => {
    // Attach temporary no-op SIGINT handler BEFORE detaching onSigint so POSIX SIG_DFL is never restored.
    process.on('SIGINT', ignoreSigintWhileSuspended);
    process.off('SIGINT', onSigint);
    process.off('SIGTSTP', onSigtstp);
    process.off('SIGCONT', onSigcont);
    if (!deps.subscribeStdin) process.stdin.off('data', onStdinData);
    try {
      if (process.stdin.isTTY) {
        try { process.stdin.setRawMode(false); } catch { /* ignore */ }
      }
      tui.compositor.leave();
      fn();
    } finally {
      tui.compositor.enter();
      if (process.stdin.isTTY) {
        try { process.stdin.setRawMode(true); } catch { /* ignore */ }
      }
      if (!deps.subscribeStdin) process.stdin.on('data', onStdinData);
      process.on('SIGINT', onSigint);
      process.off('SIGINT', ignoreSigintWhileSuspended);
      process.on('SIGTSTP', onSigtstp);
      process.on('SIGCONT', onSigcont);
      tui.compositor.invalidate();
    }
  };

  let borrower: { readonly onInput: (typed: string) => void; readonly onResize: () => void } | undefined;
  const lendTerminal: TuiSessionActions['lendTerminal'] = (onInput, onResize) => {
    borrower = { onInput, onResize };
    tui.compositor.leave();
    return () => {
      borrower = undefined;
      if (tui.closed) return;
      tui.compositor.enter();
      tui.compositor.invalidate();
      renderNow();
    };
  };

  const openExternalEditorNow = (): void => {
    let edited: ReturnType<typeof openExternalEditor> = { ok: false, text: tui.composer.getExpandedText() };
    suspendTtyForChild(() => {
      edited = openExternalEditor(tui.composer.getExpandedText());
    });
    if (edited.ok) {
      tui.composer.setChanged(edited.text);
      setTransientStatus('Your text is back from the editor');
    } else if (edited.error) {
      setTransientStatus(edited.error);
    }
    renderNow();
  };

  /** Show `text` while it is on its way to the session; to be told what goes out, and the id it gets. */
  const showSending = (text: string): { readonly sent: SentPrompt; readonly onSend: (content: string, messageId?: string) => void } => {
    const sent = showSentPrompt(tui, text);
    const onSend = (content: string, messageId?: string): void => {
      updateSentPrompt(tui, sent, content, messageId);
      renderNow();
    };
    return { sent, onSend };
  };

  /** Put a command that could not be begun back where it was written, unless something else is being written there. */
  const putBackCommand = (sessionId: string, draft: ComposerDraft): void => {
    if (sessionId !== tui.activeSessionId) {
      if (!tui.drafts.get(sessionId)?.text) keepDraft(tui, sessionId, draft);
    } else if (!tui.composer.getDraft().text) {
      tui.composer.setDraft(draft);
    }
  };

  /** How messages that are on their way are shown in the conversation. */
  const shownAs = new WeakMap<EnteredLine, SentPrompt>();
  const takenBack = new WeakSet<EnteredLine>();
  /** Those for a host that has removed this computer. They are taken back by then, and what there is to say was said. */
  const givenUp = new WeakSet<EnteredLine>();

  /** What happens when a message can't be sent. */
  const messageHooksFor = (line: EnteredLine, draft?: ComposerDraft, sent?: SentPrompt): MessageHooks => {
    if (sent) shownAs.set(line, sent);
    return {
      onQueued: () => noteEntered(tui, line, { isQueued: true }),
      isTakenBack: () => takenBack.has(line),
      onBegun: (unanswered) => {
        noteEntered(tui, line, { unanswered });
        return tui.files.soFar();
      },
      onSent: () => noteEntered(tui, line, undefined),
      onWaiting: () => {
        // What stands above the box shows that it waits.
        if (tui.closed || tui.client.getState().connection === 'connected' || tui.entered.some((message) => message.line === line)) return;
        showNote(tui, 'There is no connection. The message goes out once it is back.', false, undefined, line.sessionId);
        renderNow();
      },
      onFiles: (files) => {
        tui.sentFiles = files && { sessionId: line.sessionId, files };
        if (!tui.closed) scheduleRender();
      },
      onFailed: (err) => {
        if (givenUp.has(line)) return;
        const { sessionId } = line;
        const isMessage = tui.entered.some((message) => message.line === line);
        // It is kept with what else is not sent.
        if (tui.closed && isMessage) return;
        if (draft && isMessage) {
          for (const one of takeBackEntered(tui, line, draft)) {
            takenBack.add(one);
            const shown = shownAs.get(one);
            if (shown) dropSentPrompt(tui, shown);
          }
        } else if (draft) {
          putBackCommand(sessionId, draft);
        }
        if (tui.closed || err instanceof DeviceRemovedError) return;
        if (err instanceof SendingStoppedError) {
          setTransientStatus('Stopped. The message was not sent.');
          return;
        }
        // In its own chat, also when another one is open now
        showNote(tui, failureText(err), true, undefined, sessionId);
        renderNow();
      },
    };
  };

  /** Keeps a message from when it is entered until it is in its conversation. */
  const followMessage = (line: EnteredLine, draft: ComposerDraft, at = tui.entered.length): void => {
    tui.entered = tui.entered.toSpliced(at, 0, { line, sessionId: line.sessionId, draft });
    noteUnsent(tui);
  };
  /** The line has ended, and what was no message after all is done with it. */
  const endLine = (line: EnteredLine): void => {
    if (tui.entered.some((message) => message.line === line && !message.isQueued)) noteEntered(tui, line, undefined);
  };

  /** A typed line answers the open question. */
  const answerOpenQuestion = (rawText: string): boolean => {
    const card = openQuestionCard(tui);
    if (!card) return false;
    const step = takeQuestionLine(card, tui.questionProgress, rawText);
    if (step.kind === 'invalid') {
      // The line stays where it was written, to be corrected.
      tui.composer.setEarlier(rawText);
      setTransientStatus(step.reason);
    } else {
      tui.onePress.spend();
    }
    if (step.kind === 'send') {
      const hostGen = tui.hostGen;
      let hasFailed = false;
      tui.resolvingApprovalIds.add(card.id);
      void tui.client
        .call('approval.resolve', {
          approvalId: card.id,
          approved: step.approved,
          ...(step.answers ? { answers: step.answers } : {}),
        })
        .then(() => {
          tui.questionProgress.delete(card.id);
          if (tui.closed || tui.hostGen !== hostGen) return;
          setTransientStatus(step.approved ? 'Answer sent' : 'Question declined');
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          hasFailed = true;
          setTransientStatus(stripAllAnsi(whyNotDone("Your answer didn't arrive", err)));
        })
        .finally(() => {
          if (tui.hostGen !== hostGen) return;
          tui.resolvingApprovalIds.delete(card.id);
          noteAsked(tui);
          // The question is still there, and so is what was typed.
          if (hasFailed && tui.composer.isEmpty() && openQuestionCard(tui)?.id === card.id) tui.composer.setEarlier(rawText);
          renderNow();
        });
    }
    renderNow();
    return true;
  };

  const submitPromptText = (rawText: string, images: readonly AttachmentRecord[] = [], draft?: ComposerDraft): void => {
    const activePrompt = pluginQuestions(tui)[0];
    if (activePrompt && isBesidePluginPrompt(activePrompt, rawText)) {
      submitToChat(rawText, images, draft);
      if (pluginQuestions(tui)[0]?.promptId !== activePrompt.promptId) return;
      appendTextToTranscript(tui, pluginPromptAgain(activePrompt));
      renderNow();
      return;
    }
    if (activePrompt) {
      const parsedAnswer = parsePluginPromptAnswer(activePrompt, rawText);
      if (parsedAnswer.invalidReason) {
        // The line stays where it was written, to be corrected.
        tui.composer.setEarlier(rawText);
        setTransientStatus(parsedAnswer.invalidReason);
        renderNow();
        return;
      }
      const { promptId, pluginId } = activePrompt;
      tui.isPluginAnswerOnTheWay = true;
      tui.onePress.spend();
      const hostGen = tui.hostGen;
      const isLeft = (): boolean => tui.closed || tui.hostGen !== hostGen;
      let hasFailed = false;
      void tui.client
        .call<{ readonly resolved: boolean }>('plugins.respondPrompt', {
          promptId,
          ...(parsedAnswer.cancelled ? { cancelled: true } : { value: parsedAnswer.value, cancelled: false }),
        })
        .then(({ resolved }) => {
          if (isLeft()) return;
          tui.shownPluginQuestion = resolved ? undefined : activePrompt;
          if (resolved) showNote(tui, parsedAnswer.cancelled ? `The plugin ${pluginId} got no answer` : `The plugin ${pluginId} has your answer`);
        })
        .catch((err) => {
          if (isLeft()) return;
          hasFailed = true;
          showNote(tui, stripAllAnsi(whyNotDone(`Your answer to the plugin ${pluginId} didn't arrive`, err)), true);
        })
        .finally(() => {
          if (isLeft()) return;
          tui.isPluginAnswerOnTheWay = false;
          noteAsked(tui);
          // The question is still there, and so is what was typed.
          if (hasFailed && tui.composer.isEmpty() && pluginQuestions(tui)[0]?.promptId === promptId) tui.composer.setEarlier(rawText);
          renderNow();
        });
      renderNow();
      return;
    }
    const denied = cardBeingDenied(tui);
    if (denied) {
      const reason = rawText.trim();
      if (!reason) return;
      tui.onePress.spend();
      void sendCardAnswer(tui, { renderNow, setTransientStatus }, denied, { approved: false, reason }).then((hasArrived) => {
        // The card is still there, and so is what was typed.
        if (hasArrived || tui.closed || !tui.composer.isEmpty()) return;
        tui.denialFor = denied.id;
        if (cardBeingDenied(tui)) tui.composer.setEarlier(rawText);
        renderNow();
      });
      return;
    }
    if (!answerOpenQuestion(rawText)) submitToChat(rawText, images, draft);
  };

  const submitToChat = (rawText: string, images: readonly AttachmentRecord[], draft: ComposerDraft | undefined): void => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      renderNow();
      return;
    }
    const line = newLine();
    if (isVimQuitShortcut(trimmed)) {
      const targetLine = trimmed === ':wq' ? ':wq' : '/quit';
      // A command that still runs can change the files that `:wq` commits.
      void tui.lines
        .add(line, () => deps.executeLine(targetLine, hooksFor(line)), () => (trimmed === ':wq' ? 'after-commands' : 'at-once'))
        .catch((err) => {
          if (trimmed === ':wq') {
            showNote(tui, stripAllAnsi(whyNotDone('Not committed', err)), true, undefined, line.sessionId);
            renderNow();
          } else {
            screenHooks.exitTui();
          }
        });
      return;
    }
    typedHistory.add(trimmed);
    tui.compositor.scrollToBottom();
    const isShellCommand = trimmed.startsWith('!');
    const sending = !trimmed.startsWith('/') && !isShellCommand ? showSending(trimmed) : undefined;
    // An outside program has commands of its own, and those go out as messages.
    const command = /^\/(\S+)/.exec(trimmed)?.[1]?.toLowerCase();
    const isMessage = sending !== undefined || (command !== undefined && !tui.slashMap.has(command));
    // With no text of its own `/retry` has nothing that would have to be kept.
    const isSent = isMessage || command === 'steer' || /^\/retry\s/i.test(trimmed);
    const messageHooks = messageHooksFor(line, isSent || isShellCommand ? draft : undefined, sending?.sent);
    if (isSent) followMessage(line, draft ?? foldDraft(trimmed));
    const kindOf = (): LineKind => {
      if (isShellCommand) return 'command';
      const card = shownCard(tui);
      const isAnswer = card !== undefined && lineAnswersCard(card, trimmed);
      return isMessage && !isAnswer ? 'after-commands' : 'at-once';
    };
    renderNow();
    void tui.lines
      .add(line, async (hasBegun) => {
        if (takenBack.has(line)) return;
        await deps.executeLine(trimmed, {
          ...hooksFor(line, hasBegun),
          ...(sending ? { onSend: sending.onSend } : {}),
          messageHooks,
        }, images);
      }, kindOf)
      .then(() => endLine(line), messageHooks.onFailed);
  };

  const submitComposer = (): void => {
    const expanded = tui.composer.getExpandedText();
    const images = tui.composer.getImages();
    if (images.length > 0 && (isAnswering(tui) || /^\s*[/!]/.test(expanded))) {
      setTransientStatus('Pictures and files go with a message, not with a command or an answer. Remove them, or send them as a message');
      renderNow();
      return;
    }
    const draft = tui.composer.getDraft();
    tui.composer.clear();
    submitPromptText(expanded, images, draft);
  };

  /** What is being copied. The next copy takes its place. */
  let copying: AbortController | undefined;
  const copyActiveSelection = (): void => {
    const frame = tui.compositor.getLastFrame();
    const selected = tui.selection.hasSelection() ? tui.selection.getNormalized() : null;
    if (!frame || !selected) return;
    const isLong = selected.end.row - selected.start.row > LONG_COPY_ROWS;
    if (isLong) setTransientStatus('Copying…', 60 * 60_000);
    const saysSo = isLong || copying !== undefined;
    copying?.abort();
    const own = new AbortController();
    copying = own;
    followCopy(own, (async () => {
      const text = await tui.selection.getSelectedText(frame.historyLines, own.signal);
      const outcome = text ? await copyToClipboard(text, { writeTerminal: tui.writeStdout, cwd: tui.cwd }) : undefined;
      if (own.signal.aborted) return;
      copying = undefined;
      if (outcome) setTransientStatus(formatCopyReceipt(outcome, text.length));
      else if (saysSo) setTransientStatus('There is no text in what you selected');
    })().catch((err: unknown) => setTransientStatus(whyNotDone('Could not copy', err))));
  };

  /** Said once the chat is there, also when it was asked for once more meanwhile. */
  let resyncNotice: string | undefined;
  let resyncLines: string | undefined;
  let resyncsUnderWay = 0;
  /** Says it now, and once more when the chat is just being loaded, which clears the screen. */
  const sayAside = (text: string): void => {
    if (resyncsUnderWay > 0) resyncLines = resyncLines ? `${resyncLines}\n${text}` : text;
    appendTextToTranscript(tui, text);
    renderNow();
  };
  const sayAfterResync = (): void => {
    const [notice, lines] = [resyncNotice, resyncLines];
    resyncNotice = resyncLines = undefined;
    if (lines) appendTextToTranscript(tui, lines);
    if (notice) setTransientStatus(notice);
    else renderNow();
  };
  const resyncActiveSession = (notice?: string, lines?: string): void => {
    if (tui.closed) return;
    resyncNotice = notice ?? resyncNotice;
    resyncLines = lines ?? resyncLines;
    const hostGen = tui.hostGen;
    const switchGen = tui.sessionSwitchGen;
    const targetSid = tui.activeSessionId;
    const seq = ++activeResyncSeq;
    resyncsUnderWay += 1;
    void tui.client
      .loadSessionDetail(targetSid)
      .finally(() => { resyncsUnderWay -= 1; })
      .then(() => {
        if (
          tui.closed
          || tui.hostGen !== hostGen
          || tui.sessionSwitchGen !== switchGen
          || tui.activeSessionId !== targetSid
          || activeResyncSeq !== seq
        ) {
          return;
        }
        resetMidStreamBuffers(tui);
        tui.resolvingApprovalIds.clear();
        tui.pendingApprovalScopeConfirm = null;
        hydrateSessionTranscript(tui);
        syncSpinner();
        sayAfterResync();
      })
      .catch(() => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeSessionId === targetSid) {
          syncSpinner();
          sayAfterResync();
        }
      });
  };

  const actions: TuiSessionActions = {
    renderNow,
    scheduleRender,
    setTransientStatus,
    syncSpinner,
    stopSubscriptionPoll,
    cancelSubscriptionAuth: cancelActiveOAuthIfAny,
    closeModal,
    openWorkspaceModal,
    refreshPluginCommands,
    refreshOpenModelList,
    openShortcutsModal,
    openApprovalDetailModal,
    applyAutonomyLevel,
    triggerModelWorkspaceRefresh,
    loadProvidersForModal,
    startSubscriptionAuthFlow,
    openInBrowser: openUrlInBrowserBestEffort,
    lendTerminal,
    refreshGit,
    followCommits,
    refreshAutonomyFallback,
    resyncActiveSession,
    setThemeId: screenHooks.setThemeId,
    setSessionId: screenHooks.setSessionId,
    executeSlashLine,
    runWithSuspendedTty: suspendTtyForChild,
    completeComposerToken,
    submitPromptText,
    submitComposer,
    openCommandPalette,
    openHistorySearch,
    openBlockActionsModal,
    openExternalEditorNow,
    copyActiveSelection,
  };

  // Subscribe to daemon stream events and update transcript + Work Tree live (deduplicated + subagent-routed)
  const unsubEvents = tui.client.subscribeEvents((rawEnv: EventEnvelope) => {
    frameScheduler.batch(() => handleDaemonEvent(tui, actions, rawEnv), 'frame');
    noteAsked(tui);
  });

  let prevObservedState = tui.client.getState();
  let lastObservedConnection = prevObservedState.connection;
  let lastObservedCursor = prevObservedState.cursor;
  let needsReconnectResync = false;
  let awaitingGapSnapshot = false;

  /** The question is gone with the host that has removed this computer, so its answer would no longer be hidden. */
  const dropSecretAnswer = (approvals: readonly ApprovalRecord[]): void => {
    if (!tui.asked || tui.asked.wasWriting) return;
    const card = approvals.find(({ id }) => id === tui.asked?.id);
    if (card?.questions?.[tui.questionProgress.get(card.id)?.length ?? 0]?.secret) tui.composer.clear();
  };

  const followState = (st: ClientRuntimeState): void => {
    const prevState = prevObservedState;
    prevObservedState = st;
    if (st.connection !== 'connected') needsReconnectResync = true;
    if (lastObservedCursor > 0 && st.cursor < lastObservedCursor) {
      awaitingGapSnapshot = true;
      resetMidStreamBuffers(tui);
      tui.resolvingApprovalIds.clear();
      tui.pendingApprovalScopeConfirm = null;
    }
    const reconnectedNow = lastObservedConnection !== 'connected' && st.connection === 'connected' && needsReconnectResync;
    const gapSnapshotArrived = awaitingGapSnapshot && st.connection === 'connected' && st.cursor > 0;
    lastObservedConnection = st.connection;
    lastObservedCursor = st.cursor;

    if (reconnectedNow || gapSnapshotArrived) {
      needsReconnectResync = false;
      awaitingGapSnapshot = false;
      resetMidStreamBuffers(tui);
      tui.resolvingApprovalIds.clear();
      tui.pendingApprovalScopeConfirm = null;
      hydrateSessionTranscript(tui);
      resyncActiveSession();
      void forgetDeletedSessions(tui);
    } else {
      showLateTexts(tui, prevState.messagesBySession[tui.activeSessionId]);
    }
    dropArrivedDrafts(tui);
    if (st.isRemoved && !prevState.isRemoved) dropSecretAnswer(prevState.approvals);
    if (st.approvals !== prevState.approvals || st.pluginScreen !== prevState.pluginScreen) noteAsked(tui);
    const isSwitched = st.listChanges?.modules !== prevState.listChanges?.modules;
    if (reconnectedNow || isSwitched || st.contractChanges !== prevState.contractChanges) refreshContracts(tui, actions);
    if (reconnectedNow || isSwitched || st.channelChanges !== prevState.channelChanges) refreshChannels(tui, actions);
    if (reconnectedNow || isSwitched || st.mailChanges !== prevState.mailChanges) refreshMails(tui, actions);
    if (reconnectedNow || isSwitched || st.occasionChanges !== prevState.occasionChanges) tui.dateReminders.read(tui.client, renderNow);
    if (reconnectedNow || isSwitched || st.listChanges?.assistant !== prevState.listChanges?.assistant) {
      askAgainForAgents(tui);
      tui.assistant.read(tui, renderNow);
    }
    if (reconnectedNow || isSwitched || st.listChanges?.browser !== prevState.listChanges?.browser) tui.openBrowsers.read(tui, renderNow);
    // Without an answer the switches stay as they were.
    if (reconnectedNow || isSwitched) followModuleSwitches(tui, renderNow).catch(() => {});
    tellPages(tui, reconnectedNow, st, prevState);
    followList(tui, actions, st, prevState);
    followHosts(tui, actions, st, prevState);
    if (reconnectedNow || st.listChanges?.mcpServers !== prevState.listChanges?.mcpServers) void refreshMcpServers(tui, renderNow);
    followSessions(tui, st, prevState);
    if (reconnectedNow || isSwitched || st.fleet !== prevState.fleet || st.listChanges !== prevState.listChanges) {
      refreshSchedules(tui, actions, reconnectedNow || isSwitched ? undefined : prevState);
    }
    if (reconnectedNow || st.connectionChanges !== prevState.connectionChanges) void refreshConnections(tui, actions);
    else if (st.listChanges?.models !== prevState.listChanges?.models) void refreshOpenModelList();
    if (reconnectedNow || st.listChanges?.pinnedModels !== prevState.listChanges?.pinnedModels) void followPinnedModels(tui, actions);
    if (st.drivers !== prevState.drivers) noteDriverStatuses(tui, st.drivers);
    if (!reconnectedNow && st.listChanges?.machines !== prevState.listChanges?.machines) followUsageMachines(tui, actions);
    if (st.reasoningEffort !== prevState.reasoningEffort) showThinkingLevel(tui);
    // The open chat can have another folder or level now, and a new one is only known here once it is in the list.
    const areChatsNew = st.sessions !== prevState.sessions || st.projects !== prevState.projects;
    if (reconnectedNow || st.listChanges?.git !== prevState.listChanges?.git || (areChatsNew && sessionFolder(tui) !== gitFolder)) refreshGit();
    if (reconnectedNow || (areChatsNew && getCurrentAutonomyLevel(tui) !== levelAskedAbout)) refreshAutonomyFallback();
    if (!reconnectedNow && st.programAccounts !== prevState.programAccounts) noteProgramAccounts(tui, actions);
    if (reconnectedNow) {
      refreshCanAnswer(tui, actions);
      refreshDecisionModel(tui, actions);
      refreshUsage(tui, actions);
      refreshProgramAccounts(tui, actions);
      void fillOpenScreen();
      forgetAway(tui.activeWorkspaceModal);
    }
    syncSpinner();
    if (!reconnectedNow && !gapSnapshotArrived && isStreamingOnlyStateDelta(prevState, st, tui.activeSessionId)) return;
    scheduleRender('frame');
  };
  const unsubState = tui.client.subscribeState((st) => doByItself(() => followState(st)));

  /**
   * The host the window is on has removed this computer, and the window goes back to where it began. What was typed there and
   * isn't sent stays with its chat, and is there again once this computer is paired with the host again.
   */
  const leaveHost = async ({ said, canGoBack }: RemovalByHost): Promise<void> => {
    // One that is on its way gets no answer any more, so nobody here knows whether it has arrived
    for (const { sessionId, unanswered } of tui.entered) if (unanswered) rememberUnanswered(tui.client, sessionId, unanswered);
    for (let [next] = tui.entered; next; [next] = tui.entered) {
      for (const line of takeBackEntered(tui, next.line, next.draft)) {
        givenUp.add(line);
        takenBack.add(line);
      }
    }
    tui.compositor.scrollToBottom();
    screenHooks.resetHostState();
    hydrateSessionTranscript(tui);
    appendTextToTranscript(tui, said);
    renderNow();
    const back = canGoBack ? deps.switchHost?.('local') : undefined;
    try {
      const host = await back;
      if (host && !tui.closed) enterSwitchedHost(tui, actions, host, said);
    } catch (err) {
      if (!tui.closed) showNote(tui, failureText(err), true);
    }
    if (!tui.closed) renderNow();
  };
  /** What was said of hosts that the window isn't on. It is still to be read when the window goes to the default host. */
  const saidOfHosts: string[] = [];
  deps.onRemovedByHost?.((removal) => {
    const say = (err: unknown): void => {
      if (tui.closed) return;
      showNote(tui, stripAllAnsi(whyNotDone('The key to it could not be deleted', err)), true);
      renderNow();
    };
    removal.isForgotten.catch(say);
    if (removal.wasOpen) {
      void leaveHost(removal);
      return;
    }
    if (!removal.wasAsked || tui.closed) return;
    saidOfHosts.push(removal.said);
    sayAside(removal.said);
  });

  /** What came in together is drawn once, right away. */
  const takeInput = (events: readonly TerminalEvent[], how?: Parameters<typeof handleTerminalEvent>[3]): void => {
    // What came from the service last must stand on the screen before a key or a click counts for it.
    if (tui.modal || tui.activeWorkspaceModal) frameScheduler.flushNow();
    else if (events.length > 0) {
      tui.dateReminders.seen(tui.client);
      tui.assistant.personActs(tui);
    }
    tui.rowsOnScreen.byPerson(() => {
      frameScheduler.batch(() => {
        for (const ev of events) handleTerminalEvent(tui, actions, ev, how);
      });
    });
  };

  const schedulePendingEscapeFlush = (syncFlushStandaloneEsc: boolean, rawChunk: string): void => {
    if (tui.escapeFlushTimer) {
      clearTimeout(tui.escapeFlushTimer);
      tui.escapeFlushTimer = null;
    }
    if (tui.pasteTimeoutTimer) {
      clearTimeout(tui.pasteTimeoutTimer);
      tui.pasteTimeoutTimer = null;
    }
    if (tui.decoder.isInPaste()) {
      tui.pasteTimeoutTimer = setTimeout(() => {
        tui.pasteTimeoutTimer = null;
        if (tui.closed) return;
        tui.pasteTrackerState.inPaste = false;
        tui.pasteTrackerState.tail = '';
        takeInput(tui.decoder.flushStalePaste());
      }, PASTE_INACTIVITY_TIMEOUT_MS);
      unrefTimer(tui.pasteTimeoutTimer);
      return;
    }
    const flushDelay = tui.decoder.getPendingFlushDelayMs();
    if (flushDelay === null) return;
    if (syncFlushStandaloneEsc && rawChunk === '\x1b') {
      takeInput(tui.decoder.flushEscape());
      return;
    }
    tui.escapeFlushTimer = setTimeout(() => {
      tui.escapeFlushTimer = null;
      if (tui.closed) return;
      if (tui.decoder.hasPendingEscape()) takeInput(tui.decoder.flushEscape());
    }, flushDelay);
    unrefTimer(tui.escapeFlushTimer);
  };

  const unmarkedPastes = new UnmarkedPastes();
  /** What has come so far of a paste without marks. */
  let unmarkedPaste = '';
  const endUnmarkedPaste = (): void => {
    const text = unmarkedPaste;
    unmarkedPaste = '';
    if (text && !tui.closed) handleTerminalEvent(tui, actions, { kind: 'paste', text });
  };
  const feedDecoded = (chunk: string, syncFlushStandaloneEsc = false, isTypedAhead = false): void => {
    if (tui.escapeFlushTimer) {
      clearTimeout(tui.escapeFlushTimer);
      tui.escapeFlushTimer = null;
    }
    if (tui.pasteTimeoutTimer) {
      clearTimeout(tui.pasteTimeoutTimer);
      tui.pasteTimeoutTimer = null;
    }
    const wasInPaste = tui.decoder.isInPaste();
    unmarkedPastes.hasMarks ||= wasInPaste;
    // What was typed before the chat was open comes all at once, and its Enters are meant.
    if (!isTypedAhead && !wasInPaste && !tui.decoder.hasPendingEscape() && unmarkedPastes.isPaste(chunk)) {
      unmarkedPaste += chunk;
      tui.pasteTimeoutTimer = setTimeout(() => {
        tui.pasteTimeoutTimer = null;
        endUnmarkedPaste();
      }, PASTE_FLOOD_WINDOW_MS);
      return;
    }
    endUnmarkedPaste();
    const { hasFocus } = tui.decoder;
    const decodedEvents = tui.decoder.feed(chunk);
    // What stands on the screen is seen from now on
    if (tui.decoder.hasFocus && !hasFocus) scheduleRender('frame');
    let keyEventCount = 0;
    for (const ev of decodedEvents) {
      if (ev.kind === 'key') keyEventCount += 1;
    }
    const isBurstBatch = keyEventCount > 1;
    takeInput(decodedEvents, { isBurstBatch, isTypedAhead });
    if (wasInPaste && !tui.decoder.isInPaste()) {
      tui.pasteTrackerState.inPaste = false;
      tui.pasteTrackerState.tail = '';
    }
    schedulePendingEscapeFlush(syncFlushStandaloneEsc, chunk);
  };

  const feedRawThroughOscFilter = (raw: string, syncFlushStandaloneEsc: boolean): void => {
    if (tui.paletteProbeListener && !(syncFlushStandaloneEsc && raw === '\x1b')) {
      tui.paletteProbeListener(raw);
      return;
    }
    const { passthrough } = sweepPaletteReplies(raw, applyLateOscReply, {
      inPaste: tui.decoder.isInPaste(),
      pasteState: tui.pasteTrackerState,
    });
    if (passthrough) {
      feedDecoded(passthrough, syncFlushStandaloneEsc);
    }
  };

  // Stateful UTF-8 decoder preserves multi-byte code points (CJK, emoji, accented letters) split across stdin chunks
  const stdinUtf8Decoder = new StringDecoder('utf8');
  const onStdinData = (buf: Buffer | string): void => {
    const raw = typeof buf === 'string' ? buf : stdinUtf8Decoder.write(buf);
    if (raw && borrower) {
      borrower.onInput(raw);
    } else if (raw) {
      feedRawThroughOscFilter(raw, false);
    }
  };

  const onResize = (): void => {
    borrower?.onResize();
    drawAnew();
  };

  const restoreTtySync = (): void => {
    tui.compositor.leave();
    if (!deps.subscribeStdin && process.stdin.isTTY) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
    }
  };

  const onSigint = (): void => {
    if (isTurnRunning(tui)) {
      stopActiveSession(tui, setTransientStatus);
    } else {
      tui.finishLoop?.();
    }
  };
  const onSigterm = (): void => { tui.finishLoop?.(); };
  const onSighup = (): void => { restoreTtySync(); tui.finishLoop?.(); };
  const writeDownNow = (): void => {
    noteUnsentNow(tui);
    typedHistory.finish();
  };
  const onSigtstp = (): void => {
    restoreTtySync();
    // Stopped in the middle of its turn, it would hold up the other windows.
    writeDownNow();
    try { process.kill(process.pid, 'SIGSTOP'); } catch { /* ignore */ }
  };
  const onSigcont = (): void => {
    tui.compositor.enter();
    if (!deps.subscribeStdin && process.stdin.isTTY) {
      try { process.stdin.setRawMode(true); } catch { /* ignore */ }
    }
    tui.compositor.invalidate();
    renderNow();
  };
  let unshownLog: (() => readonly string[]) | undefined;
  const onProcessExit = (): void => {
    restoreTtySync();
    // An error ends it here, and that is the last line.
    for (const line of unshownLog?.() ?? []) process.stderr.write(`${line}\n`);
    try {
      writeDownNow();
    } catch { /* what was written down before is there */ }
  };

  let unsubExternalStdin: (() => void) | undefined;

  await new Promise<void>((resolveLoop) => {
    tui.finishLoop = (): void => {
      if (tui.closed) return;
      tui.closed = true;
      isClosing();
      frameScheduler.dispose();
      resolveLoop();
    };

    unshownLog = keepLogOffScreen();
    tui.compositor.enter();
    if (!deps.subscribeStdin) {
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(true);
      }
      process.stdin.resume();
      process.stdin.on('data', onStdinData);
    } else {
      unsubExternalStdin = deps.subscribeStdin((chunk) => onStdinData(chunk));
    }
    process.stdout.on('resize', onResize);
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    process.on('SIGHUP', onSighup);
    process.on('SIGTSTP', onSigtstp);
    process.on('SIGCONT', onSigcont);
    process.on('exit', onProcessExit);

    // Hydrate daemon's authoritative 6-level autonomy state (`off..yolo`, distinguishing `medium` vs `high`) + fallback posture
    refreshCanAnswer(tui, { renderNow });
    const { hostGen: startupHostGen, sessionSwitchGen: startupSwitchGen } = tui;
    void tui.client.call<DecisionModelState>('autonomy.get', { sessionId: tui.activeSessionId })
      .then((res) => {
        if (tui.closed || tui.hostGen !== startupHostGen || tui.sessionSwitchGen !== startupSwitchGen) return;
        let dirty = Boolean(res?.fallbackActive);
        if (tui.explicitAutonomyOverride === undefined) {
          const parsed = res?.level ? parseAutonomyLevel(res.level) : null;
          if (parsed && !tui.sawSettingsUpdate) {
            tui.explicitAutonomyOverride = parsed;
            deps.onAutonomyLevelChanged?.(parsed);
            dirty = true;
          }
        }
        levelAskedAbout = getCurrentAutonomyLevel(tui);
        tui.decisionModel = { ...res, level: levelAskedAbout };
        if (dirty) renderNow();
      })
      .catch(() => {});

    loadReplyDetails();
    refreshGit();
    followCommits();
    void refreshPluginCommands();
    tui.dateReminders.read(tui.client, renderNow);
    tui.assistant.read(tui, renderNow);
    tui.openBrowsers.read(tui, renderNow);

    // Non-blocking bounded OSC 10/11/4 probe on startup so both `auto` theme AND `dimGrid`
    // receive real terminal foreground/background colors
    triggerPaletteProbe();
    askHowSignsAreDrawn();

    syncSpinner();
    if (deps.startNote) appendTextToTranscript(tui, deps.startNote);
    const problems = [tui.foldStore.problem(), ...tui.keybindings.problems()].flatMap((problem) => problem ? [sanitizeDisplayText(problem)] : []);
    if (problems.length > 0) appendTextToTranscript(tui, problems.join('\n'), true);
    renderNow();
    // The first picture doesn't wait for it. After a crash the terminal is free again only once the crash file is written.
    setImmediate(shortenCrashFile);
    void forgetDeletedSessions(tui);

    deps.onReadyController?.({
      getLastFrame: () => tui.compositor.getLastFrame(),
      feedInput: (raw) => {
        feedRawThroughOscFilter(raw, true);
      },
      openWorkspaceModal,
      exit: () => tui.finishLoop?.(),
    });

    const prompt = deps.initialPrompt?.trim();
    const sendInitialPrompt = (promptText: string): void => {
      tui.isUsed = true;
      const line = newLine();
      const { sessionId } = line;
      const { errOut } = hooksFor(line);
      typedHistory.add(promptText);
      tui.compositor.scrollToBottom();
      const { sent, onSend } = showSending(promptText);
      const draft = foldDraft(promptText);
      const messageHooks = messageHooksFor(line, draft, sent);
      const { onFailed } = messageHooks;
      followMessage(line, draft);
      renderNow();
      // Route CLI positional `initialPrompt` directly as a plain user prompt (`turn.send`),
      // NEVER through `executeLine` (preventing `!cmd` shell execution, `/slash` invocation,
      // `:wq` git commits, or accidental `y`/`a`/`w`/`n` approval resolution).
      void tui.lines
        .add(line, async () => {
          if (tui.closed) return;
          const folder = tui.deps.sshActive ? undefined : folderOfSessionHere(tui.client, sessionId, tui.cwd);
          const message = await withMentionedFiles(tui.client, sessionId, promptText, folder, (note) => errOut(`${note}\n`));
          const { content } = message;
          onSend(content);
          await sendMessage(tui.client, 'turn.send', { sessionId, intoReply: true, ...message }, {
            ...messageHooks,
            onSent: (messageId) => {
              messageHooks.onSent?.(messageId);
              onSend(content, messageId);
            },
          });
        })
        .catch(onFailed);
    };
    // What was typed after it has to go where it goes.
    let isPromptWaiting = Boolean(prompt && deps.onOpen && !deps.typedAhead);
    if (prompt && isPromptWaiting) {
      tui.composer.setEarlier(prompt);
      renderNow();
    } else if (prompt) {
      sendInitialPrompt(prompt);
    }
    if (deps.initialScreen) {
      void openWorkspaceModal(deps.initialScreen).catch((err: unknown) => setTransientStatus(whyNotDone('It could not be opened', err)));
    }
    if (deps.typedAhead) feedDecoded(deps.typedAhead, false, true);
    deps.onOpen?.({
      isUsed: () => tui.isUsed || tui.closed,
      say: (text) => {
        if (tui.closed) return;
        appendTextToTranscript(tui, text);
        renderNow();
      },
      sendPrompt: () => {
        if (!prompt || !isPromptWaiting || tui.isUsed || tui.closed) return;
        isPromptWaiting = false;
        tui.composer.clear();
        sendInitialPrompt(prompt);
      },
      enter: (go) => frameScheduler.batch(() => {
        // The message goes along, and isn't kept as a draft of the chat that is left.
        if (isPromptWaiting) tui.composer.clear();
        const { host, id, modeOverride, autonomyLevel, said } = go();
        screenHooks.resetHostState();
        enterSwitchedHost(tui, actions, { ...host, switchedSessionId: id }, [said, ...saidOfHosts].filter(Boolean).join('\n') || undefined);
        if (modeOverride) screenHooks.setModeOverride(modeOverride);
        if (autonomyLevel) screenHooks.setAutonomyLevel(autonomyLevel, modeOverride);
        void screenHooks.refreshTools();
      }),
      howToChoose: 'Choose it under Hosts in the menu.',
    });
  }).finally(async () => {
    tui.closed = true;
    tui.onePress.stopWaiting();
    frameScheduler.dispose();
    clearTimeout(againTimer);
    watchShownAgents(tui);
    cancelActiveOAuthIfAny();
    tui.paletteProbeListener = null;
    if (tui.escapeFlushTimer) { clearTimeout(tui.escapeFlushTimer); tui.escapeFlushTimer = null; }
    if (tui.pasteTimeoutTimer) { clearTimeout(tui.pasteTimeoutTimer); tui.pasteTimeoutTimer = null; }
    try { stdinUtf8Decoder.end(); } catch { /* ignore */ }
    if (tui.modalResolve) {
      const resolvePendingModal = tui.modalResolve;
      tui.activeWorkspaceModal = null;
      tui.modal = null;
      tui.modalResolve = null;
      resolvePendingModal(null);
    }
    if (tui.spinnerInterval) { clearInterval(tui.spinnerInterval); tui.spinnerInterval = null; }
    clearInterval(waitingInterval);
    if (tui.statusClearTimer) { clearTimeout(tui.statusClearTimer); tui.statusClearTimer = null; }
    stopFollowingCommits();
    unsubEvents();
    unsubState();
    unsubSyntax();
    unsubExternalStdin?.();
    if (!deps.subscribeStdin) {
      process.stdin.off('data', onStdinData);
      if (process.stdin.isTTY) {
        try { process.stdin.setRawMode(false); } catch { /* ignore */ }
      }
      process.stdin.pause();
    }
    process.stdout.off('resize', onResize);
    const closing = deps.closing ?? new Closing((text) => { process.stderr.write(text); });
    closing.begin();
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.off('SIGHUP', onSighup);
    process.off('SIGTSTP', onSigtstp);
    process.off('SIGCONT', onSigcont);
    process.off('exit', onProcessExit);
    tui.compositor.leave();
    unshownLog?.();
    const kept = keepAllUnsent(tui);
    typedHistory.finish();
    tui.lines.close();
    for (const { stop } of tui.typedCommands.values()) stop();
    await closing.waitFor(tui.lines.settled());
    // What still waits for a connection is in the input again the next time
    await stopSending(tui.client);
    await closing.waitFor(answerSoon(tui.client, Promise.all(tui.notesOnTheWay)));
    await closing.waitFor(answerSoon(tui.client, Promise.all([...tui.textsOnTheWay].map(({ ended }) => ended)), 'session.toolOutputs'));
    for (const { giveUp, lost } of tui.textsOnTheWay) {
      giveUp();
      closing.tell(sanitizeDisplayText(lost));
    }
    await closing.waitFor(copyEnded());
    keepAllUnsent(tui, kept);
    if (!deps.closing) closing.end();
  });
}
