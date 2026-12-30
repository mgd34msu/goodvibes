import { Fragment, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import {
  ArrowUp,
  Camera,
  ChevronDown,
  GitBranch,
  Mic,
  MicOff,
  Paperclip,
  Phone,
  PhoneOff,
  Plus,
  Search,
  Square,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import {
  accountTrouble,
  approvalChoices,
  approvalDetailLabel,
  approvalKind,
  approvedText,
  askedElsewhereLine,
  askerElsewhere,
  ASSISTANT_SUGGESTIONS,
  backgroundWorkLine,
  chooseProgramModel,
  collectBranchLineage,
  createInitialClientState,
  dayLine,
  elsewhereLine,
  GoodVibesRpcError,
  isRefused,
  isSameDay,
  isStopping,
  levelOfChat,
  listedChats,
  newIdempotencyKey,
  NotReachedError,
  replyToStop,
  secretPromptIn,
  suggestedNextMessage,
  whyNotDone,
  type ClientRuntimeState,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import { waitsWhilePaused } from '@goodvibes/client-runtime/agents-at-work';
import { failedAtTheEnd } from '@goodvibes/client-runtime/turn-failure';
import {
  acpSelection,
  beforeQuestions,
  isAgentGone,
  PROGRAM_NAMES,
  programKey,
  type ApprovalRecord,
  type ApprovalAnswer,
  type ApprovalScope,
  type AutonomyLevel,
  type DriverId,
  type MessageRecord,
  type ProgramCommands,
  type ProgramRef,
  type ReasoningChoice,
  type SessionRecord,
} from '@goodvibes/contracts';
import { shownMessage, withOtherText } from '@goodvibes/contracts/message-files';
import { holdsOnlyStarted } from '@goodvibes/contracts/message-parts';
import { standsInMessage } from '@goodvibes/contracts/rpc-parts';
import { costText, type Cost } from '@goodvibes/contracts/usage';
import {
  createRafVisibilityScheduler,
  evaluateApprovalHotkey,
  hasBlockingApprovalOverlay,
  isApprovalCardVisibleInViewport,
  isApprovalHotkeyTargetBlocked,
  nextApprovalVisibilityState,
} from '../lib/approval-hotkey-guard.ts';
import { isPasskeyMissing } from '../lib/asking-in-turn.ts';
import { useOpeningPlace } from '../lib/assistant-chat.ts';
import { useChatHistory, useKeptMatch } from '../lib/chat-history.ts';
import { evaluateChatSearchKeydown } from '../lib/chat-keys.ts';
import { useChatScroll } from '../lib/chat-scroll.ts';
import {
  useBackgroundWorkLine,
  useElsewhereLine,
  useIsSessionCurrent,
  useIsSessionLoaded,
  useIsStopping,
  useReplyNotes,
  useSessionLastUsage,
  useSessionNotes,
  useSessionQueued,
  useSuggestedNextMessage,
  useThinkingByMessage,
} from '../lib/chat-state.ts';
import { useAssistant } from '../lib/assistant-here.ts';
import { aboutToChange } from '../lib/click-place.ts';
import {
  ClientStore,
  useClientStore,
  useConnectionState,
  useDriverState,
  useHasCursor,
  useOlderMessageCount,
  usePendingApprovals,
  usePendingSecretPrompts,
  usePermissionState,
  useSessionList,
  useSessionMessages,
} from '../lib/client-store.ts';
import { keepFrameWhole } from '../lib/composer-frame.ts';
import { captureDesktopScreenshot } from '../lib/desktop-actions.ts';
import { isDesktopShell } from '../lib/desktop-bridge.ts';
import { dropArrived, endSending, forgetUnanswered, isUnderWay, keyOfSending, leaveGone, noteAnswered, settleSending, useDraft, type DraftFile, type Edited, type Sending } from '../lib/drafts.ts';
import { blobAsBase64 } from '../lib/file-bytes.ts';
import { droppedFiles, pastedFiles } from '../lib/given-files.ts';
import { hasSignedOutSince } from '../lib/kept-drafts.ts';
import { lazy, loadPart, useIsPartMissing } from '../lib/lazy-part.ts';
import { linesIn } from '../lib/lines-in.ts';
import { intoView, keepFocus, rowId } from '../lib/list-over-box.ts';
import { hasOpenModal } from '../lib/modal-portal.ts';
import { keepNoticesAbove, messageField } from '../lib/notice-place.ts';
import { missingTurns, ownTurnPlaces, searchFor } from '../lib/own-turns.ts';
import { placeBefore, useHoldPage, useKeptPlace, usePlaceState } from '../lib/page-place.ts';
import {
  builtinSlashSuggestions,
  mergeSlashSuggestions,
  usePluginSlashSuggestions,
  useProgramSlashSuggestions,
} from '../lib/plugin-slash-commands.ts';
import { mayDoEverything } from '../lib/rights.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { isInputMethodKey, safeGetLocalStorage } from '../lib/safe-browser.ts';
import { saveFile } from '../lib/save-file.ts';
import { keyLetter, MOD_KEY } from '../lib/shortcut-registry.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { isTouchEnter, useTouch, useWithKey } from '../lib/touch-keyboard.ts';
import {
  loadPersistedTurnFailures,
  prepareFailedAssistantDisplay,
  reconcileTurnFailures,
  savePersistedTurnFailures,
} from '../lib/turn-failure.ts';
import { useBegunMention } from '../lib/use-begun-mention.ts';
import { useModelOptions } from '../lib/use-model-options.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { beginCall, callSound } from '../lib/voice/begin-call.ts';
import { callNow, useCallNow } from '../lib/voice/call-now.ts';
import { setWakeSettingsInStorage } from '../lib/voice/wake-settings.ts';
import { ApprovalNetwork } from './ApprovalNetwork.tsx';
import { ApprovalQuestions } from './ApprovalQuestions.tsx';
import { AssistantGreeting, HappenedRow } from './AssistantRows.tsx';
import { AutonomyChoice } from './AutonomyChoice.tsx';
import { CompactionRestoreCard } from './CompactionRestoreCard.tsx';
import { ConversationTotal } from './ConversationTotal.tsx';
import { DeletedPaths } from './DeletedPaths.tsx';
import type { EarlyKey, ListKeys } from './FileMentionList.tsx';
import { ImportButton } from './ImportButton.tsx';
import { ImportNote } from './ImportNote.tsx';
import type { InspectorTab } from './InspectorPanels.tsx';
import {
  fetchSessionTurnInjections,
  matchTurnInjectionForMessage,
  type TurnInjectionProvenanceRecord,
} from './MemoryProvenanceChip.tsx';
import { MessageRow } from './MessageRow.tsx';
import { MessagesOnTheWay } from './MessagesOnTheWay.tsx';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import { FromHere, MissingTurnRow, OwnTurnRow } from './OwnTurnRow.tsx';
import type { SettingsSection } from './SettingsModal.tsx';
import { ProgramChoice } from './ProgramChoice.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import type { OpenedChat, SentAgain } from './ReadOut.tsx';
import { ReplyNotes } from './ReplyNotes.tsx';
import { Spark } from './Spark.tsx';
import { TurnFailureRow } from './TurnFailureRow.tsx';
import { WakeBanner, WakeChip } from './WakeIndicator.tsx';
import { useChatVoice } from './useChatVoice.ts';

const ReadOut = lazy(() =>
  import('./ReadOut.tsx').then((m) => ({ default: m.ReadOut })),
);
const BranchCompareDrawer = lazy(() =>
  import('./BranchCompareDrawer.tsx').then((m) => ({ default: m.BranchCompareDrawer })),
);
const FileMentionList = lazy(() =>
  import('./FileMentionList.tsx').then((m) => ({ default: m.FileMentionList })),
);
const ModelPicker = lazy(() =>
  import('./ModelPicker.tsx').then((m) => ({ default: m.ModelPicker })),
);
const ModelOptionsMenu = lazy(() =>
  import('./ModelOptionsMenu.tsx').then((m) => ({ default: m.ModelOptionsMenu })),
);
const ProgramModelPicker = lazy(() =>
  import('./ProgramModelPicker.tsx').then((m) => ({ default: m.ProgramModelPicker })),
);
const ProgramSignInDialog = lazy(() =>
  import('./ProgramSignIn.tsx').then((m) => ({ default: m.ProgramSignInDialog })),
);
const SecretPromptCard = lazy(() =>
  import('./SecretPromptCard.tsx').then((m) => ({ default: m.SecretPromptCard })),
);
const CallPanel = lazy(() =>
  import('./CallPanel.tsx').then((m) => ({ default: m.CallPanel })),
);
const KeptDictations = lazy(() =>
  import('./KeptDictations.tsx').then((m) => ({ default: m.KeptDictations })),
);
const ScreenshotAnnotatorModal = lazy(() =>
  import('./ScreenshotAnnotatorModal.tsx').then((m) => ({ default: m.ScreenshotAnnotatorModal })),
);

const COST_NOTES: Readonly<Record<NonNullable<Cost['costIs']>, string>> = {
  estimated: 'The cost is worked out from the tokens at the prices of the providers’ APIs.',
  incomplete: 'Some of its tokens have no known price, so they are missing in the cost.',
};

/** The user wrote it: it doesn't stand for a turn that a program began by itself, or for something the assistant was told of. */
const isFromUser = (message: MessageRecord | undefined): boolean => !message?.ownTurn && !message?.happened;

const PASSKEY_WANTED = 'Your confirmation with the passkey is still needed. Send the message again.';

/** A message that was sent in the place of an earlier one. `session` is the copy of the chat it went to, when it went to one. */
interface Resent {
  readonly messageId?: string | undefined;
  readonly session?: SessionRecord | undefined;
}

function StopButton({ isStopping: isBeingStopped, title, onStop }: {
  readonly isStopping: boolean;
  readonly title: string;
  readonly onStop: () => void;
}) {
  return (
    <button
      type="button"
      className="gv-btn gv-btn-danger"
      style={{ padding: '4px 9px', fontSize: 12 }}
      title={isBeingStopped ? 'Press again to end the program at once' : title}
      onClick={onStop}
    >
      <Square size={12} /> {isBeingStopped ? 'Stopping…' : 'Stop'}
    </button>
  );
}

export function ChatView(props: {
  readonly client: GoodVibesClient | null;
  readonly state?: ClientRuntimeState | undefined;
  readonly clientStore?: ClientStore | undefined;
  /** The computer whose sessions these are. */
  readonly hostId?: string | undefined;
  readonly activeSession?: SessionRecord | undefined;
  /** The user has just made this session here, so there is nothing to wait for. */
  readonly isFresh?: boolean | undefined;
  /** Why the messages of the session could not be loaded. */
  readonly loadError?: string | undefined;
  readonly onLoadAgain?: (() => void) | undefined;
  readonly activeProjectName?: string | undefined;
  readonly activeCwd: string;
  readonly reasoningEffort: ReasoningChoice;
  /** Missing where it can't be changed. */
  readonly onChangeReasoningEffort?: ((effort: ReasoningChoice) => void) | undefined;
  /** Missing where it can't be changed. */
  readonly onChangeAutonomy?: ((level: AutonomyLevel) => Promise<void>) | undefined;
  readonly onSlashCommand: (cmd: string) => Promise<boolean>;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onSelectSession: (sessionId: string, opts?: { readonly freshlyCreated?: boolean | undefined }) => void;
  readonly onEnsureSession: () => Promise<string | undefined>;
  /** `row`: the provider, connection or program that is brought into view there. */
  readonly onOpenSettings: (section?: SettingsSection, row?: string) => void;
  readonly onOpenInspectorTab: (tab: InspectorTab) => void;
  readonly turnInjectionsOverride?: readonly TurnInjectionProvenanceRecord[] | undefined;
}) {
  const {
    client,
    state: stateProp,
    clientStore: storeProp,
    hostId = 'default',
    activeSession,
    isFresh = false,
    loadError,
    onLoadAgain,
    activeCwd,
    reasoningEffort,
    onChangeReasoningEffort,
    onChangeAutonomy,
    onSlashCommand,
    onNotify,
    onSelectSession,
    onEnsureSession,
    onOpenSettings,
    onOpenInspectorTab,
    turnInjectionsOverride,
  } = props;

  const fallbackStoreRef = useRef<ClientStore | null>(null);
  if (!fallbackStoreRef.current) {
    fallbackStoreRef.current = new ClientStore(createInitialClientState());
  }
  const effectiveStore = storeProp ?? fallbackStoreRef.current;
  const activeSessionId = activeSession?.id;

  const storeConnection = useConnectionState(effectiveStore);
  const storeSessions = useSessionList(effectiveStore);
  const storeDrivers = useDriverState(effectiveStore);
  const { autonomyLevel: storeAutonomyLevel } = usePermissionState(effectiveStore);
  const storeApprovals = usePendingApprovals(effectiveStore);
  const storeSecretPrompts = usePendingSecretPrompts(effectiveStore);
  const storeAccounts = useClientStore(effectiveStore, (known) => known.programAccounts);
  const storeHasCursor = useHasCursor(effectiveStore);
  const storeMessages = useSessionMessages(effectiveStore, activeSessionId);
  const isLoaded = useIsSessionLoaded(effectiveStore, activeSessionId);
  const isCurrent = useIsSessionCurrent(effectiveStore, activeSessionId);
  const isFirstConnecting = useClientStore(effectiveStore, (known) =>
    known.cursor === 0 && (known.connection === 'connecting'
      || (known.connection !== 'connected' && (!known.lastError || known.lastError instanceof NotReachedError))));
  const storeOlderCount = useOlderMessageCount(effectiveStore, activeSessionId);
  const storeNotes = useSessionNotes(effectiveStore, activeSessionId);
  const storeQueued = useSessionQueued(effectiveStore, activeSessionId);
  const storeIsPaused = useClientStore(effectiveStore, (known) => activeSessionId !== undefined && waitsWhilePaused(known, activeSessionId));
  const storeLastUsage = useSessionLastUsage(effectiveStore, activeSessionId);
  const storeThinkingByMessage = useThinkingByMessage(effectiveStore);
  const storeSuggestion = useSuggestedNextMessage(effectiveStore, activeSessionId);
  const storeIsStopping = useIsStopping(effectiveStore, activeSessionId);
  const replyNotes = useReplyNotes(effectiveStore, activeSessionId);
  const storeBackgroundWork = useBackgroundWorkLine(effectiveStore, activeSessionId);
  const storeElsewhere = useElsewhereLine(effectiveStore, activeSessionId);
  const storeServiceId = useClientStore(effectiveStore, (known) => known.serviceId);
  const storeRights = useClientStore(effectiveStore, (known) => known.rights);
  const storeIsLoaded = useClientStore(effectiveStore, (known) => known.isLoaded);
  // The app opens none of the assistant's own by itself.
  const storeHasChats = useClientStore(effectiveStore, (known) => listedChats(known).length > 0);

  const connection = stateProp ? stateProp.connection : storeConnection;
  const rights = stateProp ? stateProp.rights : storeRights;
  const hasEverything = mayDoEverything(rights);
  const isTouch = useTouch();
  const withKey = useWithKey();
  const sessions = stateProp ? stateProp.sessions : storeSessions;
  const autonomyLevel = levelOfChat({ autonomyLevel: stateProp ? stateProp.autonomyLevel : storeAutonomyLevel }, activeSession);
  const defaultDriver = stateProp ? stateProp.defaultDriver : storeDrivers.defaultDriver;
  const drivers = stateProp ? stateProp.drivers : storeDrivers.drivers;
  const programAccounts = stateProp ? stateProp.programAccounts : storeAccounts;
  const approvals = stateProp ? stateProp.approvals : storeApprovals;
  const secretPrompts = (stateProp ? stateProp.pendingSecretPrompts : storeSecretPrompts)
    .filter((prompt) => secretPromptIn([prompt], activeSessionId));
  const hasCursor = stateProp ? stateProp.cursor > 0 : storeHasCursor;
  const messages = stateProp
    ? (activeSessionId ? (stateProp.messagesBySession[activeSessionId] ?? []) : [])
    : storeMessages;
  const olderCount = stateProp
    ? (activeSessionId ? (stateProp.olderMessagesBySession?.[activeSessionId] ?? 0) : 0)
    : storeOlderCount;
  // Without a session: while the list of them is on its way, or the app is about to open one of it.
  const isLoading = !stateProp && !isFresh && !isLoaded
    && (activeSessionId !== undefined || storeHasChats || isFirstConnecting);
  const isNewChat = !isLoading && olderCount === 0 && messages.every(holdsOnlyStarted);
  const queued = stateProp
    ? (activeSessionId ? (stateProp.queuedBySession[activeSessionId] ?? []) : [])
    : storeQueued;
  const isPaused = stateProp ? activeSessionId !== undefined && waitsWhilePaused(stateProp, activeSessionId) : storeIsPaused;
  const lastUsage = stateProp
    ? (activeSessionId ? stateProp.lastUsageBySession[activeSessionId] : undefined)
    : storeLastUsage;
  const thinkingByMessage = stateProp ? stateProp.thinkingByMessage : storeThinkingByMessage;

  const suggestion = stateProp
    ? (activeSessionId ? suggestedNextMessage(stateProp, activeSessionId) : undefined)
    : storeSuggestion;
  const isBeingStopped = stateProp
    ? activeSessionId !== undefined && isStopping(stateProp, activeSessionId)
    : storeIsStopping;
  const backgroundWork = stateProp
    ? (activeSessionId ? backgroundWorkLine(stateProp, activeSessionId) : undefined)
    : storeBackgroundWork;
  const elsewhere = stateProp
    ? (activeSessionId ? elsewhereLine(stateProp, activeSessionId) : undefined)
    : storeElsewhere;
  /** The reply whose suggestion the user has put aside. */
  const [dismissedSuggestion, setDismissedSuggestion] = useState<string>();

  const draft = useDraft(activeSessionId, hostId, client, stateProp ? stateProp.serviceId : storeServiceId);
  const { text: composer, setText: setComposer, files: attachments, setFiles: setAttachments, edited, setEdited, endEdited } = draft;
  const isSending = draft.sending.length > 0;
  useEffect(() => {
    if (activeSessionId && !isLoading) dropArrived(activeSessionId, { messages, queued }, shownMessage);
  }, [activeSessionId, isLoading, messages, queued]);
  const [capturingScreenshot, setCapturingScreenshot] = useState(false);
  const [pendingScreenshot, setPendingScreenshot] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const editedRef = useRef(edited);
  editedRef.current = edited;
  /** The queued message whose Edit was pressed. Its field takes the focus then, and not when it is there again later. */
  const pressedEditRef = useRef<string | undefined>(undefined);
  /** Loaded, or further up. */
  const isInChat = (id: string, writtenAt: number): boolean =>
    messages.some((message) => message.id === id) || (olderCount > 0 && writtenAt <= (messages[0]?.createdAt ?? Infinity));
  /** Messages that don't stand where they were being changed any more: sent, removed, or taken back. */
  const goneWhileEdited = isLoading ? [] : Object.entries(edited).filter(([id, one]) =>
    !one.isBusy && (one.isQueued ? !queued.some((item) => item.id === id) : !isInChat(id, one.createdAt)));
  const [leftOver] = goneWhileEdited.filter(([, one]) => !one.isUntouched && one.text.trim() !== '');
  useEffect(() => {
    for (const [id, one] of goneWhileEdited) if (one.isUntouched || one.text.trim() === '') endEdited(id);
  }, [isLoading, edited, messages, queued, olderCount]);
  const [confirmRewind, setConfirmRewind] = useState<{
    readonly msg: MessageRecord;
    readonly sessionId: string;
  } | null>(null);
  const hotkeyCardRef = useRef<HTMLDivElement | null>(null);
  const hotkeyCardObservedVisibleRef = useRef(false);
  const hotkeyApprovalShownAtRef = useRef(0);
  const [expandedTools, setExpandedTools] = usePlaceState<Record<string, boolean>>('chat.openTools', {});
  const [expandedThinking, setExpandedThinking] = usePlaceState<Record<string, boolean>>('chat.openThinking', {});
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [signInTo, setSignInTo] = useState<ProgramRef>();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsButtonRef = useRef<HTMLButtonElement | null>(null);
  const [acpAgents, setAcpAgents] = useState<readonly { readonly id: string; readonly displayName: string }[]>([]);
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };
  const stopSession = (): void => {
    if (activeSessionId) void callWithStepUp('turn.cancel', replyToStop(activeSessionId, activeSession?.activeTurnId)).catch(notifyRpcErr);
  };
  const [compareOpen, setCompareOpen] = usePlaceState('chat.compare', false);
  const [lastFailureBySession, setLastFailureBySession] = useState<Record<string, string>>(loadPersistedTurnFailures);
  const [showMemoryProvenance, setShowMemoryProvenance] = useState<boolean>(() => safeGetLocalStorage('gv_show_memory_provenance') === '1');
  const [turnInjectionsState, setTurnInjectionsState] = useState<{
    readonly sessionId: string | undefined;
    readonly records: readonly TurnInjectionProvenanceRecord[];
  }>({ sessionId: undefined, records: [] });
  const {
    recording,
    speakingActive,
    wakeEnabled,
    wakePhrase,
    wakeState,
    wakeDetail,
    language: spokenLanguage,
    keptDictations,
    readDesktopDictations,
    addSpoken,
    toggleVoiceInput,
    bargeInSpeech,
    speakMessage,
  } = useChatVoice({ client, connection, chatId: activeSessionId, setComposer, onNotify });
  const call = useCallNow();
  const callHere = call && call.sessionId === activeSessionId ? call : undefined;
  const isOnCall = callHere !== undefined && callHere.phase !== 'over';
  const toggleCall = (): void => {
    if (isOnCall) {
      callHere.end();
      return;
    }
    if (!client) return;
    if (speakingActive) void bargeInSpeech();
    const sound = callSound();
    void (async () => {
      const sid = activeSessionId ?? await onEnsureSession();
      if (sid) beginCall({ client, sessionId: sid }, sound);
      else await sound?.close();
    })();
  };
  useHoldPage(() => attachments.length > 0 || isSending || recording || speakingActive || (callNow()?.phase ?? 'over') !== 'over' || branchActionInFlightRef.current || retryingTurnRef.current);

  useEffect(() => {
    const onToggle = (ev: Event): void => {
      const detail = (ev as CustomEvent<boolean>).detail;
      if (typeof detail === 'boolean') setShowMemoryProvenance(detail);
    };
    window.addEventListener('gv-memory-provenance-changed', onToggle);
    return () => window.removeEventListener('gv-memory-provenance-changed', onToggle);
  }, []);

  const [slashIndex, setSlashIndex] = useState(0);
  const mentionKeys = useRef<ListKeys | null>(null);
  /** The list above the box, whether it has commands or files. */
  const listId = useId();
  /** The marked one of the files. */
  const [fileRow, setFileRow] = useState<string>();
  /** The text at which the person closed the list above the box. */
  const [closedListAt, setClosedListAt] = useState<string>();

  // In-chat search (Ctrl+F)
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCursor, setSearchCursor] = useState(0);
  /** Counts what a person asked the search for. Each leads to its match once, however long older messages take to load. */
  const [searchCount, setSearchCount] = useState(0);
  const shownSearchRef = useRef(0);

  const retryingTurnRef = useRef(false);
  const retryGenRef = useRef(0);
  const [retryingTurn, setRetryingTurn] = useState(false);
  const branchActionInFlightRef = useRef(false);
  const branchActionGenRef = useRef(0);
  const sentAgainRef = useRef<SentAgain | undefined>(undefined);
  const unmountedRef = useRef(false);
  /** Kept here because the part that reads out may be there later than the first reply. What came while another page was open isn't read out. */
  const openedRef = useRef<OpenedChat | undefined>(undefined);
  if (unmountedRef.current || openedRef.current?.chatId !== activeSessionId) {
    openedRef.current = activeSessionId !== undefined && (isFresh || isCurrent) ? {
      chatId: activeSessionId,
      switchedAt: effectiveStore.getSnapshot().switchedAtCursorBySession?.[activeSessionId],
      messages: isFresh ? [] : storeMessages,
      notes: isFresh ? [] : storeNotes,
    } : undefined;
  }
  const [branchActionBusy, setBranchActionBusy] = useState(false);
  const inFlightApprovalIdsRef = useRef<Set<string>>(new Set());
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeSessionIdRef = useRef<string | undefined>(activeSession?.id);
  activeSessionIdRef.current = activeSession?.id;
  const prevSessionIdRef = useRef<string | undefined>(activeSession?.id);
  const hostGenRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const msgRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    hostGenRef.current += 1;
    retryGenRef.current += 1;
    retryingTurnRef.current = false;
    setRetryingTurn(false);
    branchActionGenRef.current += 1;
    branchActionInFlightRef.current = false;
    setBranchActionBusy(false);
    inFlightApprovalIdsRef.current.clear();
    return () => setConfirmRewind(null);
  }, [client]);
  useOnChange([client], () => {
    setSearchQuery('');
    setSearchCursor(0);
  });

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      branchActionGenRef.current += 1;
      branchActionInFlightRef.current = false;
    };
  }, []);

  // Reset per-session search/rewind state whenever active session changes so a search or a
  // rewind confirmation from Session A can never leak into Session B.
  useEffect(() => {
    const currentSessionId = activeSession?.id;
    if (prevSessionIdRef.current !== currentSessionId) {
      prevSessionIdRef.current = currentSessionId;
      branchActionGenRef.current += 1;
      branchActionInFlightRef.current = false;
      setBranchActionBusy(false);
      setConfirmRewind(null);
      setSearchQuery('');
      setSearchCursor(0);
    }
  }, [activeSession?.id]);

  // Track live turn.failed events per session for actionable TurnFailureRow (persisted across route switches)
  useEffect(() => {
    setLastFailureBySession(loadPersistedTurnFailures());
    if (!client) return;
    return client.subscribeEvents((env) => {
      const ev = env.event;
      if (ev.type === 'turn.failed') {
        setLastFailureBySession((prev) => {
          const next = { ...prev, [ev.sessionId]: ev.error };
          savePersistedTurnFailures(next);
          return next;
        });
      } else if (ev.type === 'turn.started' || ev.type === 'turn.completed' || ev.type === 'session.deleted') {
        setLastFailureBySession((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          savePersistedTurnFailures(next);
          return next;
        });
      }
    });
  }, [client]);

  // Ctrl+F opens in-chat search; capture-phase Escape closes search without cancelling active turn
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const action = evaluateChatSearchKeydown({
        key: e.key,
        code: e.code,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        defaultPrevented: e.defaultPrevented,
        searchOpen,
        modalOpen: hasOpenModal(),
        target: e.target,
        activeElement: typeof document !== 'undefined' ? document.activeElement : null,
        doc: typeof document !== 'undefined' ? document : null,
      });
      if (action === 'open') {
        e.preventDefault();
        setSearchOpen(true);
      } else if (action === 'close') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setSearchOpen(false);
        setSearchQuery('');
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [searchOpen]);

  const scroll = useChatScroll({ sessionId: activeSessionId, messages, thinking: thinkingByMessage, rowsRef: msgRefs });
  const ownTurns = useMemo(() => ownTurnPlaces(messages, thinkingByMessage), [messages, thinkingByMessage]);
  const missing = useMemo(() => missingTurns(storeNotes), [storeNotes]);
  const helperRow = (callId: string): (() => void) | undefined => {
    for (const { id, tools } of messages) {
      const helper = tools?.find((tool) => tool.callId === callId);
      if (helper) {
        return () => {
          setExpandedTools((prev) => ({ ...prev, [callId]: true }));
          scroll.goTo(id, helper.label);
        };
      }
    }
    return undefined;
  };
  const searchedWords = searchOpen ? searchQuery.trim().toLowerCase() : '';
  const isSearching = searchedWords !== '';
  useKeptPlace('chat.place', () => ({ chat: activeSessionId, ...scroll.place() }));
  const [isAtPlace, setIsAtPlace] = useState(false);
  const was = isAtPlace ? undefined : placeBefore<{ readonly chat?: string; readonly id?: string; readonly top?: number; readonly nth?: number }>('chat.place');
  const placeToFind = was?.chat === activeSessionId ? was?.id : undefined;
  const isPlaceLoaded = placeToFind !== undefined && messages.some(({ id }) => id === placeToFind);
  useEffect(() => {
    if (!isPlaceLoaded || placeToFind === undefined) return;
    scroll.goTo(placeToFind, '', was?.top, was?.nth);
    setIsAtPlace(true);
  }, [isPlaceLoaded, placeToFind]);
  const isAssistants = activeSession?.assistant === true;
  const assistant = useAssistant();
  const assistantName = isAssistants ? assistant?.name ?? activeSession.title : undefined;
  const opening = useOpeningPlace({
    client, isConnected: connection === 'connected', sessionId: activeSessionId, isAssistants, messages, olderCount, isLoading, scroll, rowsRef: msgRefs,
  });
  /** In the chat of the assistant, above the first message of a day that is drawn. */
  const dayAbove = (at: number): string | undefined => {
    const message = messages[at];
    if (!isAssistants || !message) return undefined;
    let above = at - 1;
    while (above >= 0 && (messages[above]!.isSummary || holdsOnlyStarted(messages[above]!) || ownTurns.empty.has(messages[above]!.id))) above -= 1;
    const before = messages[above];
    return before && isSameDay(before.createdAt, message.createdAt) ? undefined : dayLine(message.createdAt);
  };
  const history = useChatHistory({
    client,
    sessionId: activeSessionId,
    messages,
    olderCount,
    wantsAll: isSearching || (placeToFind !== undefined && !isPlaceLoaded) || opening.wantsOlder,
    search: searchedWords,
    scrollRef: scroll.boxRef,
    isAtEnd: scroll.isAtEnd,
    onError: notifyRpcErr,
  });
  const isSearchCut = isSearching && olderCount > 0 && history.hasStopped;

  const isTurnActive = activeSession?.status === 'running' || activeSession?.status === 'waiting_approval';
  const askedElsewhere = askedElsewhereLine(rights, activeSession);
  /** Shown in the empty box; one who types or attaches something has their own next message. */
  const offeredText = !isTurnActive && !isNewChat && !isSending && composer === '' && attachments.length === 0
    && suggestion?.messageId !== dismissedSuggestion
    ? suggestion?.text
    : undefined;

  const completedAssistantTurnsKey = useMemo(
    () =>
      messages
        .filter((m) => m.role === 'assistant' && m.deliveryState === 'sent')
        .map((m) => m.turnId ?? m.id)
        .join(','),
    [messages],
  );

  // Fetch structured daemon turn-injection provenance for the active session (gracefully degrading if mod-knowledge is disabled)
  useEffect(() => {
    if (turnInjectionsOverride !== undefined) return undefined;
    if (!showMemoryProvenance || !client || connection !== 'connected' || !activeSessionId || !completedAssistantTurnsKey) {
      setTurnInjectionsState((prev) =>
        prev.sessionId === activeSessionId && prev.records.length === 0
          ? prev
          : { sessionId: activeSessionId, records: [] },
      );
      return undefined;
    }
    let cancelled = false;
    void fetchSessionTurnInjections(client, activeSessionId, 64).then((records) => {
      if (cancelled) return;
      setTurnInjectionsState({ sessionId: activeSessionId, records });
    });
    return () => {
      cancelled = true;
    };
  }, [turnInjectionsOverride, showMemoryProvenance, client, connection, activeSessionId, completedAssistantTurnsKey]);

  const activeTurnInjections =
    turnInjectionsOverride ?? (turnInjectionsState.sessionId === activeSessionId ? turnInjectionsState.records : []);

  // Reconcile persisted failures ONLY on actual turn-status / session-list changes (never on cursor ticks or streaming deltas!)
  const sessionListAuthoritative = connection === 'connected' || hasCursor || sessions.length > 0;
  const trailingMessage = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const activeTrailingStatusKey = trailingMessage
    ? `${trailingMessage.id}:${trailingMessage.role}:${trailingMessage.deliveryState}`
    : '';
  const failureSessionKeys = useMemo(
    () => Object.keys(lastFailureBySession).sort().join(','),
    [lastFailureBySession],
  );
  const messagesBySessionRef = useRef<Readonly<Record<string, readonly MessageRecord[]>>>({});
  messagesBySessionRef.current = stateProp
    ? stateProp.messagesBySession
    : effectiveStore.getSnapshot().messagesBySession;
  const activeMessagesRef = useRef<readonly MessageRecord[]>(messages);
  activeMessagesRef.current = messages;

  useEffect(() => {
    if (!failureSessionKeys) return;
    const baseBySession = messagesBySessionRef.current;
    const mergedMessages: Record<string, readonly MessageRecord[]> = activeSessionId
      ? { ...baseBySession, [activeSessionId]: activeMessagesRef.current }
      : baseBySession;
    setLastFailureBySession((prev) => {
      const { next, changed } = reconcileTurnFailures({
        failures: prev,
        sessions,
        messagesBySession: mergedMessages,
        sessionListAuthoritative,
      });
      if (!changed) return prev;
      savePersistedTurnFailures(next);
      return next;
    });
  }, [activeSessionId, activeTrailingStatusKey, failureSessionKeys, sessions, sessionListAuthoritative]);

  // Full ancestor/descendant lineage for the active session (multi-level forks + cousins)
  const branchSiblings = useMemo(
    () => collectBranchLineage(activeSession, sessions),
    [activeSession, sessions],
  );

  // In-chat search matches + O(1) lookup Set
  const search = useMemo(() => searchFor(searchedWords), [searchedWords]);
  const searchMatches = useMemo(() => search(messages), [search, messages]);
  const searchMatchSet = useMemo(() => new Set(searchMatches), [searchMatches]);
  useKeptMatch(searchQuery, searchMatches, (by) => setSearchCursor((c) => c + by));

  useEffect(() => {
    if (shownSearchRef.current === searchCount) return;
    const targetId = searchMatches[searchCursor % Math.max(1, searchMatches.length)];
    if (targetId === undefined) {
      // A match that only comes with a later message is not what was searched for.
      if (olderCount === 0) shownSearchRef.current = searchCount;
      return;
    }
    shownSearchRef.current = searchCount;
    scroll.goTo(targetId, searchQuery.trim());
  }, [searchCount, searchCursor, searchMatches, olderCount]);

  const findNext = (): void => {
    if (searchMatches.length === 0) return;
    setSearchCursor((c) => (c + 1) % searchMatches.length);
    setSearchCount((n) => n + 1);
  };

  const resolveApprovalWithStepUp = async (
    approvalId: string,
    sessionId: string,
    approved: boolean,
    scope?: 'once' | 'session' | 'workspace' | 'always',
    allowNetworkOnce?: boolean,
    answers?: readonly ApprovalAnswer[],
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient || inFlightApprovalIdsRef.current.has(approvalId)) return;
    const reqHostGen = hostGenRef.current;
    const cleanSessionId = sessionId.trim() || undefined;
    inFlightApprovalIdsRef.current.add(approvalId);
    try {
      const res = await callWithStepUp<{ scope?: ApprovalScope }>('approval.resolve', {
        approvalId,
        approved,
        ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
        ...(allowNetworkOnce ? { scope: 'once', allowNetworkOnce: true } : scope ? { scope } : {}),
        ...(answers ? { answers } : {}),
      });
      if (approved && !unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
        onNotify(answers ? 'Answer sent' : approvedText(res?.scope), 'success');
      }
    } catch (err) {
      if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
        notifyRpcErr(err);
      }
    } finally {
      if (activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
        inFlightApprovalIdsRef.current.delete(approvalId);
      }
    }
  };

  // Sort active-session approvals ahead of background-session approvals and bind hotkeys
  // strictly to the single top active-session approval card rendered with (y)/(a)/(w)/(n) hints.
  const sortedApprovals = useMemo(() => {
    const active: ApprovalRecord[] = [];
    const other: ApprovalRecord[] = [];
    for (const app of approvals) {
      if (app.sessionId === activeSessionId) active.push(app);
      else other.push(app);
    }
    return [...active, ...other];
  }, [activeSessionId, approvals]);

  const hotkeyApproval = useMemo(
    () => sortedApprovals.find((x) => x.sessionId === activeSessionId),
    [activeSessionId, sortedApprovals],
  );

  // Track effective user visibility (viewport + foreground tab + focused window + no blocking modal)
  // and arrival grace window for the active hotkey approval card.
  useEffect(() => {
    hotkeyCardObservedVisibleRef.current = false;
    hotkeyApprovalShownAtRef.current = 0;
    const cardEl = hotkeyCardRef.current;
    if (!hotkeyApproval || !cardEl) return undefined;

    let viewportVisible = isApprovalCardVisibleInViewport(cardEl);
    let windowFocused = typeof document !== 'undefined' && typeof document.hasFocus === 'function'
      ? document.hasFocus()
      : true;

    const syncVisibility = (): void => {
      const doc = typeof document !== 'undefined' ? document : null;
      const docVisible = doc ? doc.visibilityState === 'visible' : true;
      const blockingOverlay = hasBlockingApprovalOverlay(doc);
      const next = nextApprovalVisibilityState(
        {
          visible: hotkeyCardObservedVisibleRef.current,
          shownAt: hotkeyApprovalShownAtRef.current,
        },
        {
          viewportVisible,
          documentVisible: docVisible,
          windowFocused,
          hasBlockingOverlay: blockingOverlay,
        },
        Date.now(),
      );
      hotkeyCardObservedVisibleRef.current = next.visible;
      hotkeyApprovalShownAtRef.current = next.shownAt;
    };

    syncVisibility();

    const onVisibilityChange = (): void => {
      viewportVisible = isApprovalCardVisibleInViewport(cardEl);
      syncVisibility();
    };
    const onWindowFocus = (): void => {
      windowFocused = true;
      viewportVisible = isApprovalCardVisibleInViewport(cardEl);
      syncVisibility();
    };
    const onWindowBlur = (): void => {
      windowFocused = false;
      syncVisibility();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWindowFocus);
      window.addEventListener('blur', onWindowBlur);
      window.addEventListener('resize', onVisibilityChange);
    }

    let intersectionObs: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      intersectionObs = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          viewportVisible = entry.isIntersecting && entry.intersectionRatio >= 0.5;
          syncVisibility();
        },
        { threshold: [0, 0.5, 1] },
      );
      intersectionObs.observe(cardEl);
    }

    const rafVisibilityScheduler = createRafVisibilityScheduler(() => {
      viewportVisible = isApprovalCardVisibleInViewport(cardEl);
      syncVisibility();
    });

    let overlayObs: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
      overlayObs = new MutationObserver(() => {
        rafVisibilityScheduler.schedule();
      });
      overlayObs.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['role', 'aria-modal', 'class', 'style', 'hidden', 'inert'],
      });
    }

    return () => {
      rafVisibilityScheduler.cancel();
      intersectionObs?.disconnect();
      overlayObs?.disconnect();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onWindowFocus);
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('resize', onVisibilityChange);
      }
      hotkeyCardObservedVisibleRef.current = false;
      hotkeyApprovalShownAtRef.current = 0;
    };
  }, [hotkeyApproval?.id]);

  // Single-key approval shortcuts (y/a/w/n) armed strictly when the docked approval card is
  // visible in the viewport past the arrival grace window and no modal/menu/inspector is blocking.
  useEffect(() => {
    // A question is answered on its card, not with the approval keys.
    if (!client || !hotkeyApproval || hotkeyApproval.questions) return;
    const onApprovalKey = (e: KeyboardEvent): void => {
      const target = e.target as Element | null;
      const doc = typeof document !== 'undefined' ? document : null;
      const activeEl = doc ? doc.activeElement : null;
      const docVisible = doc ? doc.visibilityState === 'visible' : true;
      const blockingOverlay = hasBlockingApprovalOverlay(doc);
      const cardEl = hotkeyCardRef.current;
      const liveRectVisible = isApprovalCardVisibleInViewport(cardEl);
      if (!docVisible || blockingOverlay || !liveRectVisible) {
        hotkeyCardObservedVisibleRef.current = false;
        hotkeyApprovalShownAtRef.current = 0;
        return;
      }
      const cardVisible = hotkeyCardObservedVisibleRef.current && liveRectVisible;
      const decision = evaluateApprovalHotkey({
        key: keyLetter(e),
        keyCode: e.keyCode,
        repeat: e.repeat,
        isComposing: e.isComposing,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        inFlight: inFlightApprovalIdsRef.current.size > 0 || inFlightApprovalIdsRef.current.has(hotkeyApproval.id),
        hasBlockingOverlay: blockingOverlay,
        focusOrTargetBlocked: isApprovalHotkeyTargetBlocked(target) || isApprovalHotkeyTargetBlocked(activeEl),
        documentVisible: docVisible,
        cardVisible,
        shownAt: hotkeyApprovalShownAtRef.current,
        now: Date.now(),
        scopes: approvalChoices(hotkeyApproval),
      });
      if (!decision) return;
      e.preventDefault();
      void resolveApprovalWithStepUp(
        hotkeyApproval.id,
        hotkeyApproval.sessionId,
        decision.action === 'approve',
        decision.scope,
      );
    };
    window.addEventListener('keydown', onApprovalKey);
    return () => window.removeEventListener('keydown', onApprovalKey);
  }, [client, hotkeyApproval, onNotify]);

  const { suggestions: pluginSlashSuggestions, reading: pluginCommands, load: loadPluginCommands } = usePluginSlashSuggestions(
    client, connection, rights, (stateProp ? stateProp.isLoaded : storeIsLoaded) !== false,
  );
  const programSlashSuggestions = useProgramSlashSuggestions(client, connection, activeSessionId, composer.trimStart().startsWith('/'));
  const allSlashSuggestions = useMemo(
    () => mergeSlashSuggestions(mergeSlashSuggestions(builtinSlashSuggestions(rights), pluginSlashSuggestions), programSlashSuggestions),
    [rights, pluginSlashSuggestions, programSlashSuggestions],
  );

  const slashMatches = useMemo(() => {
    const trimmed = composer.trimStart();
    if (!trimmed.startsWith('/') || trimmed.includes('\n')) return [];
    const lower = trimmed.toLowerCase();
    return allSlashSuggestions.filter((s) => s.command.toLowerCase().startsWith(lower));
  }, [allSlashSuggestions, composer]);
  const arePluginCommandsMissing = pluginCommands?.waits !== undefined && /^\s*\/\S*$/.test(composer) && closedListAt !== composer;

  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatches.length, composer]);
  const markedCommand = slashMatches[slashIndex];
  const markedRow = markedCommand ? rowId(listId, markedCommand.command) : fileRow;

  const mention = useBegunMention(composer, setComposer);
  const isPartMissing = useIsPartMissing();
  const isNamingFile = mention.begun !== undefined && !!client && connection === 'connected'
    && slashMatches.length === 0 && closedListAt !== composer && !isPartMissing;
  const [earlyKey, setEarlyKey] = useState<EarlyKey>();
  useEffect(() => { setEarlyKey(undefined); }, [composer, mention.begun, activeSessionId, isNamingFile]);

  const ingestFiles = async (fileList: FileList | readonly File[]): Promise<void> => {
    const next: DraftFile[] = [];
    const unread: string[] = [];
    for (const file of Array.from(fileList)) {
      const lowerName = file.name.toLowerCase();
      const docMime = file.type === 'application/pdf' || lowerName.endsWith('.pdf')
        ? 'application/pdf'
        : lowerName.endsWith('.docx')
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : lowerName.endsWith('.xlsx')
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : lowerName.endsWith('.pptx')
              ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
              : '';
      const about = {
        id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: file.name,
        mimeType: docMime || file.type || 'text/plain',
        sizeBytes: file.size,
      };
      if (!standsInMessage(file.size, [...attachments, ...next])) {
        // So that it is here when the message goes out.
        void loadPart(() => import('../lib/large-files.ts')).catch(() => {});
        next.push({ ...about, content: file });
        continue;
      }
      const dataBase64 = await blobAsBase64(file, file.name).catch(() => undefined);
      if (dataBase64 === undefined) unread.push(file.name);
      else next.push({ ...about, dataBase64 });
    }
    if (next.length > 0) setAttachments((prev) => [...prev, ...next]);
    if (unread.length > 0) onNotify(`Skipped ${unread.join(', ')}: could not be read`, 'error');
  };

  const removeAttachment = (file: DraftFile): void => {
    setAttachments((prev) => prev.filter((a) => a.id !== file.id));
    if (file.content === undefined || !client || !activeSessionId) return;
    // What was sent of it before a stop goes too.
    void loadPart(() => import('../lib/large-files.ts')).then(({ dropLargeFile }) => dropLargeFile(client, activeSessionId, file)).catch(() => {});
  };

  const handleSend = async (steer = false): Promise<void> => {
    if (!client) return;
    // What is sent shows at the end of the chat. A command only opens something.
    const isCommand = !steer && composer.trimStart().startsWith('/');
    if (!isCommand && (composer.trim() !== '' || attachments.length > 0)) scroll.toEnd();
    // Taken before the session is made, so that a second Enter makes no second one.
    let next = draft.startSending({ client, isSteer: steer && isTurnActive, mayBeCommand: !steer });
    /** Where it goes, and all that is sent off meanwhile. */
    let sid: string | undefined;
    while (next) {
      const sending = next;
      sid = await sendOff(sending, client, sid, (done, failure) => {
        aboutToChange();
        next = endSending(sending, done, failure);
      });
    }
  };
  useEffect(() => {
    const failure = draft.takeFailure();
    if (failure !== undefined) onNotify(failure, 'error');
  }, [draft.failure, draft.takeFailure, onNotify]);
  const latestRef = useRef({ activeSessionId, connection, onSlashCommand });
  latestRef.current = { activeSessionId, connection, onSlashCommand };

  /** Sends one message to `to`, or to a new session. Gives back where it went. */
  const sendOff = async (
    sending: Sending,
    reqClient: GoodVibesClient,
    to: string | undefined,
    onEnd: (done: 'message' | 'command' | undefined, failure?: string) => void,
  ): Promise<string | undefined> => {
    const { isSteer } = sending;
    const raw = sending.text.trim();
    const writtenIn = to ?? activeSessionId;
    /** Nobody has gone to another chat or page since. */
    const isHere = (): boolean =>
      !unmountedRef.current && activeClientRef.current === reqClient && latestRef.current.activeSessionId === writtenIn;
    let sid = to;
    let done: 'message' | 'command' | undefined;
    let failure: string | undefined;
    let isChatGone = false;
    try {
      if (sending.mayBeCommand && raw.startsWith('/')) {
        if (raw === '/model') {
          done = 'command';
          if (isHere()) setModelPickerOpen(true);
          return sid;
        }
        if (raw === '/export' || raw.startsWith('/export ')) {
          done = 'command';
          await handleExportSession(raw.includes('json') ? 'json' : 'markdown');
          return sid;
        }
        if (await (isHere() ? latestRef.current : { onSlashCommand }).onSlashCommand(raw)) done = 'command';
        if (done || !isUnderWay(sending)) return sid;
        // An outside program has commands of its own, and answers itself when it does not know one.
        const own = writtenIn
          ? await reqClient.call<ProgramCommands>('session.commands', { sessionId: writtenIn }).catch(() => undefined)
          : undefined;
        if (!own?.program) {
          failure = `There is no command "${raw.split(/\s+/)[0]}". ${isTouch ? 'Search' : `${MOD_KEY}+K`} finds every action.`;
          return sid;
        }
        if (isHere()) scroll.toEnd();
      }
      if (latestRef.current.connection !== 'connected' && isHere()) onNotify('No connection. Your message goes out once it is back.', 'info');
      if (!sid) {
        sid = await onEnsureSession();
        if (!sid) return sid;
        settleSending(sending, sid, stateProp ? stateProp.serviceId : storeServiceId);
      }
      if (!isUnderWay(sending)) return sid;
      const files = sending.files.some((file) => file.content)
        ? await (await loadPart(() => import('../lib/large-files.ts'))).sendFilesOf(reqClient, sid, sending)
        : sending.files;
      if (!files) return sid;
      const content = raw || `Attached ${files.map((file) => file.name).join(', ')}`;
      let there: Parameters<typeof keyOfSending>[3] | undefined;
      if (to) {
        // One went there before, so what this page showed then is out of date
        const { messagesBySession, queuedBySession } = reqClient.getState();
        there = { messages: messagesBySession[to] ?? [], queued: queuedBySession[to] ?? [] };
      } else if (sid !== activeSessionId) {
        there = { messages: [], queued: [] };
      } else if (!isLoading) {
        there = { messages, queued };
      }
      try {
        const sent = await callWithStepUp<{ readonly messageId?: string } | undefined>(isSteer ? 'turn.steer' : 'turn.send', {
          sessionId: sid,
          content,
          ...(files.length > 0 ? { attachments: files } : {}),
        }, { idempotencyKey: keyOfSending(sid, content, sending, there) });
        noteAnswered(sid, sent?.messageId);
      } catch (err) {
        // Nobody could be asked for the passkey once this page was left
        const reason = isStepUpCancelledError(err) ? (err as Error).cause : err;
        const isAnswered = reason === undefined || isPasskeyMissing(reason) || (reason instanceof GoodVibesRpcError && reason.code !== undefined);
        if (isAnswered) forgetUnanswered(sid);
        if (reason === undefined ? unmountedRef.current : isPasskeyMissing(reason)) failure = PASSKEY_WANTED;
        else if (reason !== undefined) throw reason;
        return sid;
      }
      done = 'message';
      if (isSteer && isHere()) onNotify('Sent into the running reply', 'info');
    } catch (err) {
      isChatGone = isRefused(err, 'SESSION_NOT_FOUND');
      failure = isChatGone ? 'The chat you wrote this in is deleted. Your message was not sent and is in the message box here.' : errMsg(err);
    } finally {
      onEnd(done, failure);
      if (isChatGone && sid) leaveGone(sid);
    }
    return sid;
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>): void => {
    setDragging(false);
    // The browser puts text into the field itself
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    const { files, problems } = droppedFiles(e.dataTransfer);
    if (files.length > 0) void ingestFiles(files);
    if (problems.length > 0) onNotify(problems.join(' '), 'error');
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = pastedFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      void ingestFiles(files);
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>): void => {
    if (e.target.files?.length) void ingestFiles(e.target.files);
    e.target.value = '';
  };

  const handleForkAt = async (msg: MessageRecord): Promise<void> => {
    const reqClient = client;
    const reqSessionId = activeSessionId;
    if (!reqClient || !reqSessionId || branchActionInFlightRef.current) return;
    const reqHostGen = hostGenRef.current;
    const reqBranchGen = ++branchActionGenRef.current;
    branchActionInFlightRef.current = true;
    setBranchActionBusy(true);
    try {
      const forked = await callWithStepUp<SessionRecord>('session.fork', {
        sessionId: reqSessionId,
        upToMessageId: msg.id,
        title: `${activeSession?.title ?? 'Chat'} (fork)`,
      }, { idempotencyKey: newIdempotencyKey() });
      if (
        unmountedRef.current
        || activeClientRef.current !== reqClient
        || hostGenRef.current !== reqHostGen
        || activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }
      onSelectSession(forked.id, { freshlyCreated: true });
      onNotify('This is a new chat with the messages up to there.', 'success');
    } catch (err) {
      if (
        !unmountedRef.current
        && activeClientRef.current === reqClient
        && hostGenRef.current === reqHostGen
        && activeSessionIdRef.current === reqSessionId
      ) {
        notifyRpcErr(err);
      }
    } finally {
      if (branchActionGenRef.current === reqBranchGen) {
        branchActionInFlightRef.current = false;
        if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
          setBranchActionBusy(false);
        }
      }
    }
  };

  const handleRewindTo = async (msg: MessageRecord, targetSessionId?: string): Promise<void> => {
    const reqClient = client;
    const reqSessionId = targetSessionId ?? activeSessionId;
    if (!reqClient || !reqSessionId || activeSessionIdRef.current !== reqSessionId) return;
    const reqHostGen = hostGenRef.current;
    try {
      const res = await callWithStepUp<{ removedMessages: number }>('session.rewind', {
        sessionId: reqSessionId,
        upToMessageId: msg.id,
      }, { idempotencyKey: newIdempotencyKey() });
      if (unmountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
      await reqClient.loadSessionDetail(reqSessionId);
      if (unmountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
      setLastFailureBySession((prev) => {
        if (!(reqSessionId in prev)) return prev;
        const next = { ...prev };
        delete next[reqSessionId];
        savePersistedTurnFailures(next);
        return next;
      });
      onNotify(`The chat goes on from there. ${res.removedMessages === 1 ? '1 newer message is' : `${res.removedMessages} newer messages are`} gone.`, 'info');
    } catch (err) {
      if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) notifyRpcErr(err);
    }
  };

  /**
   * Sends an earlier message again, or another text in its place, and its files along. The service does all of it in one call. So
   * whatever ends meanwhile, the page or the connection, the message is not lost between two.
   */
  const resend = (messageId: string, inCopy: boolean, content?: string, idempotencyKey = newIdempotencyKey()): Promise<Resent> =>
    callWithStepUp<Resent>('turn.resend', { sessionId: activeSessionId, messageId, ...(content === undefined ? {} : { content }), inCopy }, { idempotencyKey })
      .catch((err: unknown) => {
        throw isRpcNotFound(err) ? new Error('GoodVibes on that computer is too old to send a message again. Update it there first.') : err;
      });

  /** @param change what the message was changed to; without it the message goes out as it was, for another reply */
  const resendInBranch = async (message: MessageRecord, change?: Edited): Promise<void> => {
    const reqClient = client;
    const reqSessionId = activeSessionId;
    if (!reqClient || !reqSessionId || branchActionInFlightRef.current || change?.isBusy) return;
    const reqHostGen = hostGenRef.current;
    const reqBranchGen = ++branchActionGenRef.current;
    const sentAt = performance.now();
    // When the page ends before the answer, the same change is sent once all the same
    const sent = change && { ...change, key: change.key ?? newIdempotencyKey() };
    let isSent = false;
    if (sent) setEdited(message.id, { ...sent, isBusy: true });
    branchActionInFlightRef.current = true;
    setBranchActionBusy(true);
    try {
      const { session: branch, messageId } = await resend(message.id, true, sent && withOtherText(message.content, sent.text.trim()), sent?.key);
      isSent = true;
      if (sent) endEdited(message.id, sent.text);
      if (unmountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
      // Another chat that was opened meanwhile stays open
      if (branch && activeSessionIdRef.current === reqSessionId) {
        sentAgainRef.current = { chatId: branch.id, messageId };
        onSelectSession(branch.id, { freshlyCreated: true });
      }
      onNotify('Sent in a branch of its own. The chat before it is kept.', 'success');
    } catch (err) {
      if (
        !unmountedRef.current
        && activeClientRef.current === reqClient
        && hostGenRef.current === reqHostGen
        && (activeSessionIdRef.current === reqSessionId || branchActionGenRef.current === reqBranchGen)
      ) {
        notifyRpcErr(err);
      }
    } finally {
      if (sent && !isSent && !hasSignedOutSince(sentAt)) setEdited(message.id, sent);
      if (branchActionGenRef.current === reqBranchGen) {
        branchActionInFlightRef.current = false;
        if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
          setBranchActionBusy(false);
        }
      }
    }
  };

  const handleEditAndResend = async (msgIndex: number, newText: string): Promise<void> => {
    const message = messages[msgIndex];
    const change = message && edited[message.id];
    if (message && change?.text === newText && newText.trim()) await resendInBranch(message, change);
  };

  const handleRegenerate = async (assistantIndex: number): Promise<void> => {
    if (!client || !activeSessionId || branchActionInFlightRef.current) return;
    const replyId = messages[assistantIndex]?.id;
    /** The user's message before the reply. */
    const promptBefore = (list: readonly MessageRecord[]): MessageRecord | undefined =>
      list.slice(0, Math.max(0, list.findIndex((m) => m.id === replyId))).findLast((m) => m.role === 'user' && isFromUser(m));
    const known = await history.messagesWith((loaded) => promptBefore(loaded) !== undefined);
    const prompt = known && promptBefore(known);
    if (prompt && activeSessionIdRef.current === activeSessionId) await resendInBranch(prompt);
  };

  const handleRetryFailedTurn = async (): Promise<void> => {
    const reqClient = client;
    const reqSessionId = activeSessionId;
    if (!reqClient || !reqSessionId || retryingTurnRef.current) return;
    const reqHostGen = hostGenRef.current;
    const reqRetryGen = ++retryGenRef.current;
    retryingTurnRef.current = true;
    setRetryingTurn(true);
    const isSameHost = (): boolean =>
      activeClientRef.current === reqClient
      && hostGenRef.current === reqHostGen;
    const isStillActiveSession = (): boolean =>
      !unmountedRef.current
      && isSameHost()
      && activeSessionIdRef.current === reqSessionId;
    try {
      const known = await history.messagesWith((loaded) => loaded.some((m) => m.role === 'user'));
      const prompt = known?.findLast((m) => m.role === 'user');
      if (!prompt || !isFromUser(prompt) || !isStillActiveSession()) return;
      await resend(prompt.id, false);
      if (isStillActiveSession()) {
        onNotify('Trying it again…', 'info');
      } else if (!unmountedRef.current && isSameHost()) {
        onNotify('Trying it again in the other chat…', 'info');
      }
    } catch (err) {
      if (!unmountedRef.current && isSameHost()) {
        notifyRpcErr(err);
      }
    } finally {
      if (retryGenRef.current === reqRetryGen) {
        retryingTurnRef.current = false;
        if (!unmountedRef.current) {
          setRetryingTurn(false);
        }
      }
    }
  };

  const handleExportSession = async (format: 'markdown' | 'json'): Promise<void> => {
    if (!client || !activeSessionId) return;
    try {
      const res = await client.call<{ content: string; format: string }>('session.export', {
        sessionId: activeSessionId,
        format,
        redactForExport: true,
      });
      const blob = new Blob([res.content], { type: format === 'json' ? 'application/json' : 'text/markdown' });
      await saveFile(`goodvibes-${activeSessionId}.${format === 'json' ? 'json' : 'md'}`, blob, onNotify, 'The chat is saved as a file');
    } catch (err) {
      notifyRpcErr(err);
    }
  };

  const activeDriverId: DriverId = activeSession?.driverId ?? defaultDriver;
  const selectedAcpAgentId = useMemo(() => {
    return activeDriverId === 'acp' ? acpSelection(activeSession?.model).acpAgentId ?? '' : '';
  }, [activeDriverId, activeSession?.model]);
  const program: ProgramRef = { driverId: activeDriverId, acpAgentId: selectedAcpAgentId || undefined };
  const programName = selectedAcpAgentId
    ? acpAgents.find((agent) => agent.id === selectedAcpAgentId)?.displayName ?? selectedAcpAgentId
    : PROGRAM_NAMES[activeDriverId];
  /** Why the program of the conversation takes no message now. */
  const programTrouble = activeSession && accountTrouble(programAccounts, program, activeSession.projectId);
  const chooseModel = async (modelId: string | undefined): Promise<void> => {
    const sid = activeSessionId ?? await onEnsureSession();
    if (!sid || !client) return;
    try {
      const notice = await chooseProgramModel(callWithStepUp, sid, program, modelId, hasEverything);
      onNotify(modelId ? `${modelId} answers from now on` : `${programName} takes the model it chooses itself`, 'success');
      if (notice) onNotify(notice);
    } catch (err) { notifyRpcErr(err); }
  };
  const modelOptions = useModelOptions({
    client,
    session: activeSession,
    program,
    programName,
    autonomyLevel,
    message: composer,
    moment: `${connection}:${isTurnActive}:${modelPickerOpen}`,
    call: callWithStepUp,
    onError: notifyRpcErr,
  });
  const { view: optionsView, onKey: onThinkingKey } = modelOptions;
  useEffect(() => {
    window.addEventListener('keydown', onThinkingKey);
    return () => window.removeEventListener('keydown', onThinkingKey);
  }, [onThinkingKey]);

  useEffect(() => {
    if (!client || activeDriverId !== 'acp') {
      return;
    }
    let cancelled = false;
    void client
      .call<{
        readonly agents?: readonly { readonly id: string; readonly displayName?: string | undefined }[] | undefined;
        readonly persisted?: readonly { readonly id: string; readonly name?: string | undefined; readonly enabled?: boolean | undefined }[] | undefined;
      }>('acp.agents.list', {})
      .then((res) => {
        if (cancelled) return;
        const byId = new Map<string, string>();
        for (const a of res?.agents ?? []) {
          if (a?.id) byId.set(a.id, a.displayName?.trim() || a.id);
        }
        for (const p of res?.persisted ?? []) {
          if (p?.id && p.enabled !== false && !byId.has(p.id)) {
            byId.set(p.id, p.name?.trim() || p.id);
          }
        }
        setAcpAgents([...byId.entries()].map(([id, displayName]) => ({ id, displayName })));
      })
      .catch(() => {
        // Non-fatal: ACP agent list may be unavailable on restricted/disconnected clients
      });
    return () => {
      cancelled = true;
    };
    // The service sends the accounts anew when an agent was added or removed.
  }, [client, activeDriverId, activeSessionId, programAccounts]);

  /** In the settings: where the model of the chat comes from, or its program. */
  const openProviderSettings = (): void => {
    const [provider, model] = activeSession?.model?.split('/', 2) ?? [];
    onOpenSettings('providers', activeDriverId === 'native' ? model && provider : programKey(activeDriverId, program.acpAgentId));
  };
  const signInToProgram = (): void => {
    if (activeDriverId === 'native' || isAgentGone(program, programAccounts ?? [program])) openProviderSettings();
    else setSignInTo(program);
  };

  const greeting = useMemo(() => {
    const hour = new Date().getHours();
    if (hour < 12) return 'Good morning';
    if (hour < 18) return 'Good afternoon';
    return 'Good evening';
  }, []);

  const shortModelLabel = useMemo(() => {
    const raw = acpSelection(activeSession?.model).model?.trim();
    if (!raw) return activeDriverId === 'native' ? 'Choose a model' : 'Its own model';
    const slashIdx = raw.lastIndexOf('/');
    return slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;
  }, [activeDriverId, activeSession?.model]);

  // Stable callbacks for memoized MessageRow so streaming tokens do not re-render earlier rows
  const handleRegisterMsgRef = useCallback((messageId: string, el: HTMLElement | null) => {
    msgRefs.current[messageId] = el;
  }, []);
  const handleToggleThinking = useCallback((messageId: string) => {
    setExpandedThinking((prev) => ({ ...prev, [messageId]: !prev[messageId] }));
  }, []);
  const handleToggleTool = useCallback((callId: string) => {
    setExpandedTools((prev) => ({ ...prev, [callId]: !prev[callId] }));
  }, []);
  const handleStartEditMsg = useCallback((message: MessageRecord) => {
    const { id, createdAt } = message;
    // With what it was changed to while it was still in the queue
    const inQueue = editedRef.current[id];
    setEdited(id, { ...(inQueue ?? { text: shownMessage(message), isUntouched: true }), isQueued: false, createdAt });
  }, [setEdited]);
  const handleChangeEditingText = useCallback(({ id, createdAt }: MessageRecord, text: string) => {
    setEdited(id, { text, isQueued: false, createdAt });
  }, [setEdited]);
  const handleRequestRewindMsg = useCallback((msg: MessageRecord) => {
    const sid = activeSessionIdRef.current;
    if (sid) setConfirmRewind({ msg, sessionId: sid });
  }, []);
  const handleSaveEditRef = useRef(handleEditAndResend);
  handleSaveEditRef.current = handleEditAndResend;
  const handleSaveEditStable = useCallback((msgIndex: number, newText: string) => {
    void handleSaveEditRef.current(msgIndex, newText);
  }, []);
  const handleRegenerateRef = useRef(handleRegenerate);
  handleRegenerateRef.current = handleRegenerate;
  const handleRegenerateStable = useCallback((assistantIndex: number) => {
    void handleRegenerateRef.current(assistantIndex);
  }, []);
  const handleForkAtRef = useRef(handleForkAt);
  handleForkAtRef.current = handleForkAt;
  const handleForkAtStable = useCallback((msg: MessageRecord) => {
    void handleForkAtRef.current(msg);
  }, []);
  const handleSpeakRef = useRef(speakMessage);
  handleSpeakRef.current = speakMessage;
  const handleSpeakStable = useCallback((text: string) => {
    void handleSpeakRef.current(text);
  }, []);
  const handleExportRef = useRef(handleExportSession);
  handleExportRef.current = handleExportSession;
  const handleExportMarkdownStable = useCallback(() => {
    void handleExportRef.current('markdown');
  }, []);

  return (
    <div
      className={`gv-chat-root ${dragging ? 'dragging' : ''}`}
      data-state={isNewChat ? 'new' : 'active'}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      {/* Branch Switcher & In-Chat Search bar */}
      {(branchSiblings.length > 0 || searchOpen) && (
        <div className="gv-search-bar">
          {branchSiblings.length > 0 && (
            <div className="gv-row">
              <GitBranch size={13} />
              <select
                aria-label="Branch of this chat"
                className="gv-select"
                value={activeSessionId ?? ''}
                onChange={(e) => onSelectSession(e.target.value)}
              >
                {branchSiblings.map((b) => (
                  <option key={b.id} value={b.id}>Branch: {b.title}</option>
                ))}
              </select>
              <button
                type="button"
                className="gv-btn"
                onClick={() => setCompareOpen(true)}
              >
                Compare Branches
              </button>
            </div>
          )}
          {searchOpen && (
            <div className="gv-row-wrap" data-chat-search="true" style={{ flex: 1 }}>
              <Search size={13} />
              <input
                autoFocus
                className="gv-input"
                aria-label="Search in this chat"
                style={{ flex: '1 1 160px', maxWidth: 280 }}
                placeholder="Search in this chat"
                value={searchQuery}
                onChange={(e) => { setSearchQuery(e.target.value); setSearchCursor(0); setSearchCount((n) => n + 1); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isInputMethodKey(e)) findNext();
                }}
              />
              <span className="gv-muted" style={{ fontSize: 12 }}>
                {searchMatches.length > 0
                  ? `${(searchCursor % searchMatches.length) + 1}/${searchMatches.length}`
                  : isSearching && !history.isLoading && '0 matches'}
                {isSearching && history.isLoading && ' Searching earlier messages…'}
                {isSearchCut && '. Earlier messages were not searched.'}
              </span>
              {isSearchCut && (
                <button type="button" className="gv-btn" onClick={() => void history.load()}>Try again</button>
              )}
              {searchMatches.length > 1 && (
                <button type="button" className="gv-btn" onClick={findNext}>Next</button>
              )}
              <button type="button" className="gv-icon-btn" aria-label="Close the search" onClick={() => { setSearchOpen(false); setSearchQuery(''); }}>
                <X size={13} />
              </button>
            </div>
          )}
        </div>
      )}

      <section
        ref={scroll.boxRef}
        className="gv-chat-scroll"
        onScroll={() => {
          scroll.onScroll();
          opening.onScroll();
          history.loadNearTop();
        }}
        onClickCapture={scroll.onClick}
      >
      <div ref={scroll.contentRef} className="gv-chat-content">
        {isLoading ? (
          loadError !== undefined && connection === 'connected' ? (
            <div className="gv-lazy-fallback gv-row-wrap" role="alert">
              <span>{whyNotDone('The messages could not be loaded', loadError)}</span>
              {onLoadAgain && <button type="button" className="gv-btn" onClick={onLoadAgain}>Try again</button>}
            </div>
          ) : <div className="gv-lazy-fallback">Loading Chat…</div>
        ) : (() => {
          /** Stands in the place of the summary, and at the beginning when the chat shows none. */
          const compactionCard = (summary?: MessageRecord): ReactNode => (
            <CompactionRestoreCard
              client={client}
              sessionId={activeSessionId}
              isConnected={connection === 'connected'}
              messageCount={messages.length}
              disabled={isTurnActive}
              handoffText={summary?.content}
              actions={summary && (
                <FromHere message={summary} isBusy={branchActionBusy} onForkAt={handleForkAtStable} onRequestRewind={handleRequestRewindMsg} />
              )}
              onRestored={() => {
                if (activeSessionId && client) {
                  void client.loadSessionDetail(activeSessionId).catch(() => {});
                }
              }}
              onNotify={onNotify}
            />
          );

          if (isNewChat) {
            return (
              <>
                {compactionCard()}
                <div className="gv-empty-hero">
                  {isAssistants ? <AssistantGreeting greeting={greeting} /> : (
                    <div className="gv-greeting-row">
                      <span className="gv-hero-gem"><Spark size={26} /></span>
                      <h2 className="gv-greeting-title">{greeting}</h2>
                    </div>
                  )}
                  <ImportNote store={effectiveStore} sessionId={activeSessionId} />
                  <ReplyNotes notes={replyNotes.get(undefined)} />
                </div>
              </>
            );
          }

          const trailingMsg = messages[messages.length - 1];
          const isTrailingCompletedAssistant = trailingMsg?.role === 'assistant' && trailingMsg.deliveryState === 'sent';
          const isActiveSessionMissing = Boolean(
            activeSessionId && sessionListAuthoritative && !sessions.some((s) => s.id === activeSessionId),
          );
          const liveFailure = activeSessionId && !isTrailingCompletedAssistant && !isActiveSessionMissing
            ? lastFailureBySession[activeSessionId]
            : undefined;
          const failedTrailing = trailingMsg?.deliveryState === 'failed' ? trailingMsg : failedAtTheEnd(messages);
          const failedTrailingThinking = failedTrailing
            ? (thinkingByMessage[failedTrailing.id] ?? failedTrailing.thinking)
            : undefined;
          const failedTrailingDisplay = failedTrailing && failedTrailing.role === 'assistant'
            ? prepareFailedAssistantDisplay({
                message: failedTrailing,
                thinkingText: failedTrailingThinking,
                liveFailure,
              })
            : undefined;
          const failureText = liveFailure ?? failedTrailingDisplay?.extractedError ?? (failedTrailing ? failedTrailing.content || 'No reason was given.' : undefined);
          const hasFailureRow = Boolean(!isTurnActive && failureText);

          const { start, end } = scroll.drawn;
          const topSpacerPx = scroll.heightOf(0, start);
          const bottomSpacerPx = scroll.heightOf(end, messages.length);

          return (
            <>
              {olderCount > 0 && (
                <button
                  type="button"
                  className="gv-btn gv-earlier-messages"
                  disabled={history.isLoading}
                  onClick={() => void history.load()}
                >
                  {history.isLoading ? 'Loading earlier messages…' : 'Show earlier messages'}
                </button>
              )}
              <ImportNote store={effectiveStore} sessionId={activeSessionId} />
              {olderCount === 0 && replyNotes.has(undefined) && (
                <div className="gv-message-wrap"><ReplyNotes notes={replyNotes.get(undefined)} /></div>
              )}
              {!messages.some((m) => m.isSummary) && compactionCard()}
              {topSpacerPx > 0 && (
                <div
                  className="gv-virtual-spacer"
                  style={{ height: topSpacerPx, flexShrink: 0 }}
                  aria-hidden="true"
                />
              )}
              {messages.slice(start, end).map((m, localIdx) => {
                const idx = start + localIdx;
                const missingText = missing.get(m.id);
                const notes = replyNotes.get(m.id);
                // What a session started before its first reply shows in Fleet.
                if (holdsOnlyStarted(m) || ownTurns.empty.has(m.id)) {
                  return (
                    <Fragment key={m.id}>
                      {missingText !== undefined && <MissingTurnRow text={missingText} />}
                      <ReplyNotes notes={notes} />
                    </Fragment>
                  );
                }
                const trailingCard = missingText === undefined ? undefined : <MissingTurnRow text={missingText} />;
                if (m.isSummary) {
                  return (
                    <div key={m.id} className="gv-message-wrap" data-message-index={idx}>
                      <article
                        ref={(el) => handleRegisterMsgRef(m.id, el)}
                        aria-posinset={idx + 1}
                        aria-setsize={messages.length}
                        className={`gv-message ${searchMatchSet.has(m.id) ? 'search-match' : ''}`}
                      >
                        {compactionCard(m)}
                      </article>
                      <ReplyNotes notes={notes} />
                      {trailingCard}
                    </div>
                  );
                }
                const day = dayAbove(idx);
                if (m.happened) {
                  return (
                    <HappenedRow
                      key={m.id}
                      message={m}
                      happened={m.happened}
                      index={idx}
                      totalCount={messages.length}
                      day={day}
                      isSearchHit={searchMatchSet.has(m.id)}
                      branchActionBusy={branchActionBusy}
                      trailingCard={<><ReplyNotes notes={notes} />{trailingCard}</>}
                      onRegisterRef={handleRegisterMsgRef}
                      onForkAt={handleForkAtStable}
                      onRequestRewind={handleRequestRewindMsg}
                    />
                  );
                }
                if (m.ownTurn) {
                  return (
                    <OwnTurnRow
                      key={m.id}
                      message={m}
                      ownTurn={m.ownTurn}
                      index={idx}
                      totalCount={messages.length}
                      day={day}
                      isFolded={ownTurns.byMessage.get(m.id)?.isFolded === true}
                      isSearchHit={searchMatchSet.has(m.id)}
                      branchActionBusy={branchActionBusy}
                      trailingCard={<><ReplyNotes notes={notes} />{trailingCard}</>}
                      onRegisterRef={handleRegisterMsgRef}
                      helperRow={helperRow}
                      onForkAt={handleForkAtStable}
                      onRequestRewind={handleRequestRewindMsg}
                    />
                  );
                }
                const isFailedTrailingAssistant = Boolean(
                  hasFailureRow && failedTrailing && m.id === failedTrailing.id && m.role === 'assistant',
                );
                // Suppress trailing failed assistant bubble ONLY when it has no partial text, tools, reasoning, or attachments
                if (isFailedTrailingAssistant && failedTrailingDisplay?.suppressBubble) {
                  return <Fragment key={m.id}><ReplyNotes notes={notes} />{trailingCard}</Fragment>;
                }
                const displayContent = isFailedTrailingAssistant && failedTrailingDisplay
                  ? failedTrailingDisplay.displayContent
                  : m.content;
                const thinkingText = thinkingByMessage[m.id] ?? m.thinking;
                const change = edited[m.id]?.isQueued === false ? edited[m.id] : undefined;
                const turnInjection =
                  m.role === 'assistant' && m.deliveryState === 'sent'
                    ? matchTurnInjectionForMessage(m, activeTurnInjections)
                    : undefined;

                return (
                  <MessageRow
                    key={m.id}
                    message={m}
                    index={idx}
                    totalCount={messages.length}
                    isAssistants={isAssistants}
                    day={day}
                    displayContent={displayContent}
                    thinkingText={thinkingText}
                    isThinkingExpanded={Boolean(expandedThinking[m.id])}
                    expandedTools={expandedTools}
                    isSearchHit={searchMatchSet.has(m.id)}
                    editingText={change?.text}
                    isTurnActive={isTurnActive}
                    ownTurn={ownTurns.byMessage.get(m.id)}
                    isGoingOn={ownTurns.goingOn.has(m.id)}
                    branchActionBusy={branchActionBusy || change?.isBusy === true}
                    showMemoryProvenance={showMemoryProvenance}
                    turnInjection={turnInjection}
                    notes={notes}
                    client={client}
                    trailingCard={trailingCard}
                    onRegisterRef={handleRegisterMsgRef}
                    onToggleThinking={handleToggleThinking}
                    onToggleTool={handleToggleTool}
                    onStartEdit={handleStartEditMsg}
                    onChangeEditingText={handleChangeEditingText}
                    onSaveEdit={handleSaveEditStable}
                    onCancelEdit={endEdited}
                    onRegenerate={handleRegenerateStable}
                    onForkAt={handleForkAtStable}
                    onRequestRewind={handleRequestRewindMsg}
                    onSpeak={handleSpeakStable}
                    onExportMarkdown={handleExportMarkdownStable}
                    onNotify={onNotify}
                  />
                );
              })}
              {bottomSpacerPx > 0 && (
                <div
                  className="gv-virtual-spacer"
                  style={{ height: bottomSpacerPx, flexShrink: 0 }}
                  aria-hidden="true"
                />
              )}
            </>
          );
        })()}
        {(() => {
          const trailingMsg = messages[messages.length - 1];
          const isTrailingCompletedAssistant = trailingMsg?.role === 'assistant' && trailingMsg.deliveryState === 'sent';
          const isActiveSessionMissing = Boolean(
            activeSessionId && sessionListAuthoritative && !sessions.some((s) => s.id === activeSessionId),
          );
          const liveFailure = activeSessionId && !isTrailingCompletedAssistant && !isActiveSessionMissing
            ? lastFailureBySession[activeSessionId]
            : undefined;
          const failedTrailing = trailingMsg?.deliveryState === 'failed' ? trailingMsg : failedAtTheEnd(messages);
          const failedTrailingThinking = failedTrailing
            ? (thinkingByMessage[failedTrailing.id] ?? failedTrailing.thinking)
            : undefined;
          const failedTrailingDisplay = failedTrailing && failedTrailing.role === 'assistant'
            ? prepareFailedAssistantDisplay({
                message: failedTrailing,
                thinkingText: failedTrailingThinking,
                liveFailure,
              })
            : undefined;
          const failureText = liveFailure ?? failedTrailingDisplay?.extractedError ?? (failedTrailing ? failedTrailing.content || 'No reason was given.' : undefined);
          if (!failureText || isTurnActive || isLoading) return null;
          return (
            <TurnFailureRow
              errorText={failureText}
              retrying={retryingTurn}
              onRetry={isFromUser(messages.findLast((m) => m.role === 'user')) ? () => void handleRetryFailedTurn() : undefined}
              onSwitchModel={() => setModelPickerOpen(true)}
              onSignIn={hasEverything ? signInToProgram : undefined}
              onOpenSettings={hasEverything ? (section) => (section === 'providers' ? openProviderSettings() : onOpenSettings(section)) : undefined}
            />
          );
        })()}
      </div>
      </section>
      <Suspense fallback={null}>
        <ReadOut store={effectiveStore} chatId={activeSessionId} isCurrent={isFresh || isCurrent} openedRef={openedRef} sentAgainRef={sentAgainRef} />
      </Suspense>

      {programTrouble && (
        <div className="gv-banner-warn" style={{ margin: '0 14px 8px' }} role="status">
          <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span>{programTrouble}</span>
            {hasEverything && <button type="button" className="gv-btn" onClick={openProviderSettings}>Settings</button>}
          </div>
        </div>
      )}

      {leftOver && (
        <div className="gv-banner-warn" style={{ margin: '0 14px 8px' }} role="status">
          <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span>
              {isInChat(leftOver[0], leftOver[1].createdAt)
                ? 'This message was sent while you were changing it.'
                : 'The message you were changing is no longer in this chat.'}{' '}
              Your changes are still here.
            </span>
            <div className="gv-row">
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                onClick={() => {
                  const [id, { text }] = leftOver;
                  setComposer((prev) => (prev.trim() ? `${prev.trim()}\n${text.trim()}` : text.trim()));
                  endEdited(id);
                }}
              >
                Write a New Message With Them
              </button>
              <button type="button" className="gv-btn" onClick={() => endEdited(leftOver[0])}>
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {(sortedApprovals.length > 0 || secretPrompts.length > 0) && (
        <section className="gv-approval-tray" aria-label="Pending approvals">
          {secretPrompts.map((prompt) => (
            <Suspense key={prompt.id} fallback={null}>
              <SecretPromptCard prompt={prompt} client={client} hostId={hostId} onNotify={onNotify} />
            </Suspense>
          ))}
          {sortedApprovals.map((app) => {
            const appSession = sessions.find((s) => s.id === app.sessionId);
            const isOtherSession = app.sessionId !== activeSessionId;
            const isHotkeyTarget = hotkeyApproval?.id === app.id;
            const namesKeys = isHotkeyTarget && !isTouch;
            const choices = approvalChoices(app);
            return (
              <div
                key={app.id}
                ref={isHotkeyTarget ? hotkeyCardRef : undefined}
                className="gv-approval-card"
                role="alert"
              >
                <div className="gv-approval-head">
                  <strong>{app.askedBy ? `${app.askedBy} asks` : 'Approval Required'} ({approvalKind(app)})</strong>
                  <span className="gv-row" style={{ gap: 6 }}>
                    {app.elsewhere ? <span className="gv-pill">{askerElsewhere(app)}</span> : isOtherSession && (
                      <button type="button" className="gv-pill" onClick={() => onSelectSession(app.sessionId)}>
                        Chat: {appSession?.title ?? app.sessionId}
                      </button>
                    )}
                    <span className="gv-pill">{app.toolName}</span>
                  </span>
                </div>
                {(!app.questions || beforeQuestions(app)) && <div>{app.summary}</div>}
                <DeletedPaths id={app.id} deletes={app.deletes} />
                {app.detail && app.detailKind && (
                  <div className="gv-muted" style={{ fontSize: 12 }}>{approvalDetailLabel(app.detailKind)}</div>
                )}
                {app.detail && <pre className="gv-code">{app.detail}</pre>}
                {app.folder && <div className="gv-muted" style={{ fontSize: 12 }}>Folder: {app.folder}</div>}
                {app.reason && <div className="gv-muted" style={{ fontSize: 12 }}>Reason: {app.reason}</div>}
                <ApprovalNetwork approval={app} />
                {app.covers && (
                  <div className="gv-muted" style={{ fontSize: 12, marginTop: 4 }}>Longer answers cover: {app.covers}</div>
                )}
                {app.questions ? (
                  <ApprovalQuestions
                    questions={app.questions}
                    onSend={(answers) => void resolveApprovalWithStepUp(app.id, app.sessionId, true, 'once', false, answers)}
                    onDecline={() => void resolveApprovalWithStepUp(app.id, app.sessionId, false)}
                  />
                ) : (
                <div className="gv-row-wrap">
                  {app.networkIsolated && (
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, true, 'once', true)}
                    >
                      Approve Once (With Network)
                    </button>
                  )}
                  {choices.includes('once') && (
                    <button
                      type="button"
                      className={`gv-btn ${app.networkIsolated ? '' : 'gv-btn-accent'}`}
                      onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, true, 'once')}
                    >
                      {namesKeys
                        ? (app.networkIsolated ? 'Approve Once Offline (y)' : 'Approve Once (y)')
                        : (app.networkIsolated ? 'Approve Once (Offline)' : 'Approve Once')}
                    </button>
                  )}
                  {choices.includes('session') && (
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, true, 'session')}
                    >
                      {namesKeys ? 'Approve for This Chat (a)' : 'Approve for This Chat'}
                    </button>
                  )}
                  {choices.includes('workspace') && (
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, true, 'workspace')}
                    >
                      {namesKeys ? 'Approve for This Project (w)' : 'Approve for This Project'}
                    </button>
                  )}
                  {choices.includes('always') && (
                    <button
                      type="button"
                      className="gv-btn"
                      title="Don't ask for this again, in any chat"
                      onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, true, 'always')}
                    >
                      Approve Always
                    </button>
                  )}
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, false)}
                  >
                    {namesKeys ? 'Deny (n)' : 'Deny'}
                  </button>
                </div>
                )}
              </div>
            );
          })}
        </section>
      )}

      {queued.length > 0 && (
        <section className="gv-queued-tray" aria-label="Messages waiting to be sent">
          <div className="gv-row-between">
            <strong>Waiting to Be Sent ({queued.length}), in this order</strong>
            <span className="gv-muted" style={{ fontSize: 12 }}>
              {isPaused
                ? 'This chat is paused until you resume it in Fleet.'
                : `${isTouch ? 'Send Now' : `${MOD_KEY}+Enter`} sends a message into the running reply instead`}
            </span>
          </div>
          {queued.map((item, idx) => {
            const changed = edited[item.id]?.text;
            const saveQueuedEdit = async (): Promise<void> => {
              if (!client || !activeSessionId || !changed?.trim()) return;
              try {
                await callWithStepUp('queue.edit', {
                  sessionId: activeSessionId,
                  itemId: item.id,
                  content: withOtherText(item.content, changed.trim()),
                });
                endEdited(item.id, changed);
              } catch (err) {
                notifyRpcErr(err);
              }
            };
            return (
              <div key={item.id} className="gv-queued-item">
                {changed !== undefined ? (
                  <div className="gv-row" style={{ flex: 1 }}>
                    <textarea
                      autoFocus={pressedEditRef.current === item.id}
                      data-kept
                      className="gv-input"
                      style={{ flex: 1 }}
                      aria-label={`Queued message ${idx + 1}`}
                      enterKeyHint="enter"
                      rows={linesIn(changed, 1, 6)}
                      value={changed}
                      onChange={(e) => setEdited(item.id, { text: e.target.value, isQueued: true, createdAt: item.createdAt })}
                      onKeyDown={(e) => {
                        if (isInputMethodKey(e) || isTouchEnter(e)) return;
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void saveQueuedEdit();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          endEdited(item.id);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      onClick={() => void saveQueuedEdit()}
                    >
                      Save
                    </button>
                    <button type="button" className="gv-btn" onClick={() => endEdited(item.id)}>Cancel</button>
                  </div>
                ) : (
                  <>
                    <span>
                      <strong>#{idx + 1}</strong> {shownMessage(item)}
                      {item.attachments?.map(({ id, name }) => (
                        <Fragment key={id}>{' '}<span className="gv-pill"><Paperclip size={11} /> {name}</span></Fragment>
                      ))}
                    </span>
                    <div className="gv-row">
                      {!item.ownTurn && <button
                        type="button"
                        className="gv-btn"
                        onClick={() => {
                          pressedEditRef.current = item.id;
                          setEdited(item.id, { text: shownMessage(item), isQueued: true, createdAt: item.createdAt, isUntouched: true });
                        }}
                      >
                        Edit
                      </button>}
                      <button
                        type="button"
                        className="gv-btn gv-btn-danger"
                        onClick={() => client && activeSessionId && void callWithStepUp('queue.delete', { sessionId: activeSessionId, itemId: item.id }).catch(notifyRpcErr)}
                      >
                        Remove
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </section>
      )}

      <footer ref={keepNoticesAbove} className="gv-composer-wrap">
        {callHere && (
          <Suspense fallback={null}>
            <CallPanel call={callHere} store={effectiveStore} onNotify={onNotify} />
          </Suspense>
        )}
        <WakeBanner
          state={wakeState}
          detail={wakeDetail}
          phrase={wakePhrase}
          onDisable={() => setWakeSettingsInStorage(false)}
        />
        {keptDictations.length > 0 && (
          <Suspense fallback={null}>
            <KeptDictations
              dictations={keptDictations}
              client={client}
              language={spokenLanguage}
              onText={addSpoken}
              onNotify={onNotify}
              onDesktopChange={readDesktopDictations}
            />
          </Suspense>
        )}
        {elsewhere !== undefined && (
          <div className="gv-background-work" role="status">
            <span className="gv-truncate" title={elsewhere}>{elsewhere}</span>
          </div>
        )}
        {askedElsewhere !== undefined && <div className="gv-banner-warn" role="status" style={{ fontSize: 12, marginBottom: 8 }}>{askedElsewhere}</div>}
        {backgroundWork !== undefined && !isTurnActive && (
          <div className="gv-background-work" role="status">
            <span className="gv-truncate" title={backgroundWork}>{backgroundWork}</span>
            <StopButton isStopping={isBeingStopped} title="Stop this work" onStop={stopSession} />
          </div>
        )}
        {isSending && <MessagesOnTheWay sending={draft.sending} files={draft.onTheWay} />}
        <div ref={keepFrameWhole} className="gv-composer">
          {(slashMatches.length > 0 || arePluginCommandsMissing) && (
            <div id={listId} className="gv-slash-popup" role="listbox" aria-label="Slash commands" onMouseDown={keepFocus}>
              {slashMatches.map((item, i) => (
                <button
                  key={item.command}
                  id={rowId(listId, item.command)}
                  ref={i === slashIndex ? intoView : undefined}
                  type="button"
                  role="option"
                  aria-selected={i === slashIndex}
                  className={`gv-slash-item ${i === slashIndex ? 'active' : ''}`}
                  onClick={() => {
                    if (item.command.endsWith(' ') && composer !== item.command) {
                      setComposer(item.command);
                    } else if (item.command.trim() === '/model') {
                      setComposer('');
                      setModelPickerOpen(true);
                    } else if (item.command === '/export') {
                      setComposer('');
                      void handleExportSession('markdown');
                    } else {
                      setComposer('');
                      void onSlashCommand(item.command.trim()).catch((err) => notifyRpcErr(err));
                    }
                  }}
                >
                  <code>{item.command.trim()}</code>
                  <span className="gv-muted">{item.description}</span>
                </button>
              ))}
              {arePluginCommandsMissing && <ReadingLine reading={pluginCommands} what="The commands of your plugins" onLoad={loadPluginCommands} />}
            </div>
          )}

          {isNamingFile && client && mention.begun !== undefined && (
            <Suspense
              fallback={earlyKey && (
                <div className="gv-slash-popup"><div className="gv-muted" role="status" style={{ fontSize: 12, padding: '7px 10px' }}>Looking through the project…</div></div>
              )}
            >
              <FileMentionList
                id={listId}
                client={client}
                folder={activeCwd || '.'}
                begun={mention.begun}
                keys={mentionKeys}
                early={earlyKey}
                onEarly={setEarlyKey}
                onRow={setFileRow}
                onPick={mention.insert}
                onSend={() => void handleSend()}
              />
            </Suspense>
          )}

          {attachments.length > 0 && (
            <div className="gv-row-wrap">
              {attachments.map((att) => (
                <span key={att.id} className="gv-pill gv-attach-chip">
                  <Paperclip size={12} />
                  {att.name}
                  <button
                    type="button"
                    className="gv-icon-btn"
                    aria-label={`Remove ${att.name}`}
                    onClick={() => removeAttachment(att)}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {offeredText !== undefined && (
            <button
              type="button"
              className="gv-suggestion-use"
              aria-label="Use the suggested message"
              // The box keeps the focus, and a phone its keyboard.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => setComposer((draft) => draft || offeredText)}
            >
              <kbd className="gv-kbd">Tab</kbd>
              <span className="gv-suggestion-touch">Use</span>
            </button>
          )}
          <textarea
            ref={mention.box}
            data-kept
            aria-label="Message"
            aria-autocomplete="list"
            aria-controls={markedRow && listId}
            aria-activedescendant={markedRow}
            className={offeredText !== undefined ? 'gv-suggested' : undefined}
            rows={linesIn(composer, 2, 8)}
            enterKeyHint="enter"
            placeholder={
              isTurnActive
                ? isTouch ? 'The arrow sends it after this reply, Send Now into it' : `Enter sends it after this reply, ${MOD_KEY}+Enter into it`
                : assistantName
                  ? offeredText ?? `Write to ${assistantName}`
                  : isNewChat
                    ? 'Ask GoodVibes anything'
                    : offeredText ?? 'Reply to GoodVibes'
            }
            value={composer}
            onPaste={handlePaste}
            onChange={(e) => setComposer(e.target.value)}
            onKeyDown={(e) => {
              if (isInputMethodKey(e)) return;
              // A command is its whole message, so there Enter takes the marked one. A file is chosen with a tap.
              if (isTouchEnter(e) && slashMatches.length === 0) return;
              if (offeredText !== undefined && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
                if (e.key === 'Tab' || e.key === 'ArrowRight') {
                  e.preventDefault();
                  setComposer(offeredText);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setDismissedSuggestion(suggestion?.messageId);
                  return;
                }
              }
              if (e.key === 'Escape' && (slashMatches.length > 0 || arePluginCommandsMissing)) {
                e.preventDefault();
                e.stopPropagation();
                // With no command that begins like this it can be the path of a file, so the text stays.
                if (slashMatches.length === 0) setClosedListAt(composer);
                else setComposer((c) => (c.trimStart().startsWith('/') ? '' : c));
                return;
              }
              if (isNamingFile && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const keys = mentionKeys.current;
                // The list can be on its way itself.
                const isEarly = !keys && (e.key === 'Enter' || e.key === 'Tab');
                if (isEarly) setEarlyKey({ key: e.key, begun: mention.begun });
                if (isEarly || (keys ? keys(e.key) : earlyKey !== undefined && e.key === 'Escape')) {
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.key === 'Escape') setClosedListAt(composer);
                  return;
                }
              }
              if (slashMatches.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSlashIndex((i) => (i + 1) % slashMatches.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                  return;
                }
                if (e.key === 'Tab') {
                  e.preventDefault();
                  setComposer(slashMatches[slashIndex]?.command ?? slashMatches[0]!.command);
                  return;
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  const chosen = slashMatches[slashIndex]?.command ?? slashMatches[0]!.command;
                  if (chosen.endsWith(' ') && composer !== chosen) {
                    e.preventDefault();
                    setComposer(chosen);
                    return;
                  }
                  if (composer.trim() !== chosen.trim()) {
                    e.preventDefault();
                    setComposer('');
                    if (chosen === '/export') {
                      void handleExportSession('markdown');
                    } else {
                      void onSlashCommand(chosen).catch((err) => notifyRpcErr(err));
                    }
                    return;
                  }
                }
              }
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void handleSend(true);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend(false);
              }
            }}
          />

          <div className="gv-composer-bar">
            <div className="gv-row-wrap">
              <input ref={fileInputRef} type="file" multiple hidden onChange={handleFileChange} />
              <button
                type="button"
                className="gv-icon-btn"
                title="Attach images or files"
                aria-label="Attach images or files"
                onClick={() => fileInputRef.current?.click()}
              >
                <Plus size={16} />
              </button>
              {isDesktopShell() && (
                <button
                  type="button"
                  className="gv-icon-btn"
                  title="Take a picture of your screen, draw on it and attach it"
                  aria-label="Take a picture of your screen"
                  disabled={capturingScreenshot}
                  onClick={() => {
                    if (capturingScreenshot) return;
                    setCapturingScreenshot(true);
                    void captureDesktopScreenshot()
                      .then(setPendingScreenshot)
                      .catch((err) => {
                        if (!unmountedRef.current) onNotify(errMsg(err), 'error');
                      })
                      .finally(() => setCapturingScreenshot(false));
                  }}
                >
                  <Camera size={15} />
                </button>
              )}
              <button
                type="button"
                className={`gv-icon-btn ${recording ? 'active' : ''}`}
                title={recording ? 'Stop recording' : 'Speak your message'}
                aria-label={recording ? 'Stop recording' : 'Speak your message'}
                onClick={toggleVoiceInput}
              >
                {recording ? <MicOff size={15} /> : <Mic size={15} />}
              </button>
              <button
                type="button"
                className={`gv-icon-btn ${isOnCall ? 'active' : ''}`}
                title={isOnCall ? 'End the call' : 'Call: talk, and hear the answers'}
                aria-label={isOnCall ? 'End the call' : 'Call'}
                disabled={!client}
                onClick={toggleCall}
              >
                {isOnCall ? <PhoneOff size={15} /> : <Phone size={15} />}
              </button>
              {speakingActive && (
                <button
                  type="button"
                  className="gv-icon-btn active"
                  title="Stop reading aloud"
                  aria-label="Stop reading aloud"
                  onClick={() => void bargeInSpeech()}
                >
                  <VolumeX size={15} />
                </button>
              )}
              <WakeChip
                state={wakeState}
                phrase={wakePhrase}
                onToggle={() => setWakeSettingsInStorage(!wakeEnabled, wakePhrase)}
              />
              {!isNewChat && (
                <button
                  type="button"
                  className="gv-icon-btn"
                  title={withKey('Search in this chat', `${MOD_KEY}+F`)}
                  aria-label="Search in this chat"
                  onClick={() => setSearchOpen((v) => !v)}
                >
                  <Search size={14} />
                </button>
              )}
              {lastUsage && (
                <span className="gv-pill" title={`Tokens and cost of the last reply${lastUsage.costIs ? `. ${COST_NOTES[lastUsage.costIs]}` : ''}`}>
                  {lastUsage.inputTokens.toLocaleString()} in, {lastUsage.outputTokens.toLocaleString()} out
                  {lastUsage.costUsd !== undefined ? ` · ${costText(lastUsage)}` : ''}
                </span>
              )}
              {client && activeSessionId && !isNewChat && connection === 'connected' && (
                <ConversationTotal client={client} sessionId={activeSessionId} isAnswering={isTurnActive} onNotify={onNotify} />
              )}
            </div>

            <div className="gv-composer-choices">
              <ProgramChoice
                label="Program for this chat"
                client={client}
                programs={drivers}
                className="gv-composer-harness-select"
                value={activeDriverId}
                onChange={(nextDriver) => {
                  void (async () => {
                    const sid = activeSessionId ?? await onEnsureSession();
                    if (!sid || !client) return;
                    try {
                      await callWithStepUp('session.update', { sessionId: sid, driverId: nextDriver });
                      if (hasEverything) await callWithStepUp('settings.set', { key: 'drivers.default', value: nextDriver }).catch(() => {});
                    } catch (err) {
                      notifyRpcErr(err);
                    }
                  })();
                }}
              />
              {activeDriverId === 'acp' && (
                <select
                  aria-label="ACP agent"
                  className="gv-composer-harness-select"
                  value={selectedAcpAgentId}
                  onChange={(e) => {
                    const nextAgentId = e.target.value.trim();
                    void (async () => {
                      const sid = activeSessionId ?? await onEnsureSession();
                      if (!sid || !client) return;
                      try {
                        await callWithStepUp('session.update', {
                          sessionId: sid,
                          acpAgentId: nextAgentId || null,
                        });
                        onNotify(
                          nextAgentId ? `${acpAgents.find((a) => a.id === nextAgentId)?.displayName ?? nextAgentId} answers from now on` : 'The ACP agent of your settings answers from now on',
                          'success',
                        );
                      } catch (err) {
                        notifyRpcErr(err);
                      }
                    })();
                  }}
                >
                  <option value="">From the Settings</option>
                  {selectedAcpAgentId && !acpAgents.some((a) => a.id === selectedAcpAgentId) && (
                    <option value={selectedAcpAgentId}>{selectedAcpAgentId}</option>
                  )}
                  {acpAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.displayName === agent.id ? agent.id : `${agent.displayName} (${agent.id})`}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="gv-composer-model-btn"
                title={activeDriverId === 'native'
                  ? `Model: ${activeSession?.model || 'none chosen'} · Reasoning: ${reasoningEffort}`
                  : `Model: ${acpSelection(activeSession?.model).model || `${programName}'s own default`}`}
                onClick={() => setModelPickerOpen(true)}
              >
                <span className="gv-truncate" style={{ maxWidth: 165 }}>{shortModelLabel}</span>
                {optionsView && (optionsView.summary || optionsView.isFast) && (
                  <span className="gv-model-options-inline">
                    <span className="gv-truncate" style={{ maxWidth: 110 }}>{optionsView.summary}</span>
                    {optionsView.isFast && <Zap size={12} aria-label="Fast" />}
                  </span>
                )}
                <ChevronDown size={13} />
              </button>
              {optionsView && (
                <button
                  ref={optionsButtonRef}
                  type="button"
                  className="gv-composer-model-btn gv-composer-options-btn"
                  title={`Model options${optionsView.summary ? `: ${optionsView.summary}` : ''}${optionsView.isFast ? ', fast' : ''}`}
                  aria-haspopup="dialog"
                  onClick={() => setOptionsOpen(true)}
                >
                  <span className="gv-truncate" style={{ maxWidth: 165 }}>{optionsView.summary || (optionsView.isFast ? '' : 'Options')}</span>
                  {optionsView.isFast && <Zap size={13} aria-label="Fast" />}
                  <ChevronDown size={13} />
                </button>
              )}
              <AutonomyChoice
                level={autonomyLevel}
                chatKey={`${hostId}/${activeSessionId ?? ''}`}
                isOff={connection !== 'connected' || !onChangeAutonomy}
                onChange={(level) => onChangeAutonomy?.(level)}
              />
              <div className="gv-composer-actions">
                {isTurnActive && activeSessionId && (
                  <>
                    <button
                      type="button"
                      className="gv-btn"
                      style={{ padding: '4px 9px', fontSize: 12 }}
                      disabled={!composer.trim() && attachments.length === 0}
                      title={withKey('Send it into the running reply', `${MOD_KEY}+Enter`)}
                      onClick={() => void handleSend(true)}
                    >
                      <Zap size={13} /> Send Now
                    </button>
                    <StopButton isStopping={isBeingStopped} title={withKey('Stop the reply', 'Esc')} onStop={stopSession} />
                  </>
                )}
                <button
                  type="button"
                  className="gv-send-circle"
                  aria-label={isTurnActive ? 'Send after this reply' : 'Send message'}
                  title={withKey(isTurnActive ? 'Send it after this reply' : 'Send message', 'Enter')}
                  disabled={!composer.trim() && attachments.length === 0}
                  onClick={() => void handleSend(false)}
                >
                  <ArrowUp size={16} />
                </button>
              </div>
            </div>
          </div>
        </div>

        {isNewChat && isAssistants && (
          <div className="gv-suggestions">
            {ASSISTANT_SUGGESTIONS.map(([label, text]) => (
              <button key={label} type="button" className="gv-suggestion-chip" onClick={() => { setComposer(text); messageField()?.focus(); }}>{label}</button>
            ))}
          </div>
        )}
        {isNewChat && !isAssistants && (
          <div className="gv-suggestions">
            <button
              type="button"
              className="gv-suggestion-chip"
              onClick={() => setComposer('Inspect the working tree and summarize recent changes.')}
            >
              Sum up what changed
            </button>
            <button
              type="button"
              className="gv-suggestion-chip"
              onClick={() => onOpenInspectorTab('git')}
            >
              Look at the changes
            </button>
            <button
              type="button"
              className="gv-suggestion-chip"
              onClick={() => onOpenInspectorTab('fleet')}
            >
              See the agents
            </button>
            {hasEverything && (
              <button
                type="button"
                className="gv-suggestion-chip"
                onClick={() => onOpenSettings('harnesses')}
              >
                Set up programs and models
              </button>
            )}
            <ImportButton className="gv-suggestion-chip" />
          </div>
        )}
      </footer>

      {modelPickerOpen && activeDriverId !== 'native' && (
        <Suspense fallback={null}>
          <ProgramModelPicker
            client={client}
            program={program}
            programName={programName}
            currentModel={activeSession?.model}
            onClose={() => setModelPickerOpen(false)}
            onSelectModel={(modelId) => void chooseModel(modelId)}
            options={optionsView}
            onChooseOption={modelOptions.choose}
            onOpenOptions={() => {
              setModelPickerOpen(false);
              setOptionsOpen(true);
            }}
            onSignIn={hasEverything ? signInToProgram : undefined}
          />
        </Suspense>
      )}
      {client && signInTo && (
        <Suspense fallback={null}>
          <ProgramSignInDialog client={client} program={signInTo} onNotify={onNotify} onClose={() => setSignInTo(undefined)} />
        </Suspense>
      )}

      {optionsOpen && optionsView && (
        <Suspense fallback={null}>
          <ModelOptionsMenu
            view={optionsView}
            anchor={optionsButtonRef.current}
            onChoose={modelOptions.choose}
            onOpened={modelOptions.refresh}
            onClose={() => setOptionsOpen(false)}
          />
        </Suspense>
      )}

      {modelPickerOpen && activeDriverId === 'native' && (
        <Suspense fallback={null}>
          <ModelPicker
            open={modelPickerOpen}
            onClose={() => setModelPickerOpen(false)}
            client={client}
            currentModel={activeSession?.model ?? ''}
            reasoningEffort={reasoningEffort}
            onSelectModel={(model) => {
              void (async () => {
                const sid = activeSessionId ?? await onEnsureSession();
                if (!sid || !client) return;
                try {
                  await callWithStepUp('session.update', { sessionId: sid, model });
                  if (hasEverything) await callWithStepUp('settings.set', { key: 'model.default', value: model }).catch(() => {});
                  onNotify(`${model} answers from now on`, 'success');
                } catch (err) { notifyRpcErr(err); }
              })();
            }}
            onChangeReasoningEffort={onChangeReasoningEffort}
            onSignIn={hasEverything ? () => onOpenSettings('providers') : undefined}
          />
        </Suspense>
      )}

      {compareOpen && activeSession && !isLoading && (
        <Suspense fallback={null}>
          <BranchCompareDrawer
            open={compareOpen}
            initialMode="chat"
            onClose={() => setCompareOpen(false)}
            client={client}
            activeCwd={activeCwd}
            store={effectiveStore}
            activeSession={activeSession}
            branchSiblings={branchSiblings}
            onSelectSession={onSelectSession}
            onNotify={onNotify}
          />
        </Suspense>
      )}

      {pendingScreenshot && (
        <Suspense fallback={null}>
          <ScreenshotAnnotatorModal
            open
            screenshot={pendingScreenshot}
            onClose={() => setPendingScreenshot(null)}
            onAttach={(picture) => {
              setPendingScreenshot(null);
              void ingestFiles([picture]);
            }}
          />
        </Suspense>
      )}

      <ConfirmDialog
        open={confirmRewind !== null}
        title="Go Back to This Message?"
        message="Everything after it is deleted from this chat. This can't be undone."
        confirmLabel="Go Back"
        danger
        onCancel={() => setConfirmRewind(null)}
        onConfirm={() => {
          const pending = confirmRewind;
          setConfirmRewind(null);
          if (pending) {
            void handleRewindTo(pending.msg, pending.sessionId);
          }
        }}
      />

      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
