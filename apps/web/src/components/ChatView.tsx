import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent } from 'react';
import {
  ArrowUp,
  Brain,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  GitBranch,
  Mic,
  MicOff,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  type ApprovalRecord,
  type DriverId,
  type MessageRecord,
  type ReasoningEffort,
  type SessionRecord,
} from '@goodvibes/contracts';
import { AnsiText } from '../lib/ansi-renderer.tsx';
import { evaluateChatSearchKeydown } from '../lib/keyboard-shortcut-guards.ts';
import { hasOpenModal } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeCopyText, safeGetLocalStorage } from '../lib/safe-browser.ts';
import {
  loadPersistedTurnFailures,
  prepareFailedAssistantDisplay,
  reconcileTurnFailures,
  savePersistedTurnFailures,
} from '../lib/turn-failure.ts';
import {
  DEFAULT_WAKE_PHRASES,
  WakeWordController,
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  selectSupportedAudioMimeType,
  setWakeSettingsInStorage,
  type WakeRuntimeState,
} from '../lib/voice/wake-runtime.ts';
import { VoiceStreamClient } from '../lib/voice-stream-client.ts';
import {
  APPROVAL_HOTKEY_GRACE_MS,
  evaluateApprovalHotkey,
  hasBlockingApprovalOverlay,
  isApprovalCardVisibleInViewport,
  isApprovalHotkeyTargetBlocked,
  nextApprovalVisibilityState,
} from '../lib/approval-hotkey-guard.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { BranchCompareDrawer, collectBranchLineage } from './BranchCompareDrawer.tsx';
import { CompactionRestoreCard } from './CompactionRestoreCard.tsx';
import type { InspectorTab } from './InspectorPanels.tsx';
import { MarkdownMessage, isSafeAttachmentImageMime } from './MarkdownMessage.tsx';
import {
  MemoryProvenanceChip,
  fetchSessionTurnInjections,
  matchTurnInjectionForMessage,
  type TurnInjectionProvenanceRecord,
} from './MemoryProvenanceChip.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import type { SettingsSection } from './SettingsModal.tsx';
import { Spark } from './Spark.tsx';
import { TurnFailureRow } from './TurnFailureRow.tsx';
import { WakeBanner, WakeChip } from './WakeIndicator.tsx';

export interface ComposerAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly dataBase64?: string | undefined;
  readonly textPreview: string;
}

interface SlashCommandSuggestion {
  readonly command: string;
  readonly description: string;
}

const SLASH_SUGGESTIONS: readonly SlashCommandSuggestion[] = [
  { command: '/new', description: 'Start a new chat session' },
  { command: '/autonomy ', description: 'Set autonomy slider (off, low, medium, high, max, yolo)' },
  { command: '/model ', description: 'Set active model (e.g. anthropic/claude-sonnet-4)' },
  { command: '/mode ', description: 'Switch permission mode (ask, jev-decides, plan, just-vibes, yolo)' },
  { command: '/diff', description: 'Open Diff & Git inspector' },
  { command: '/git', description: 'Open Git & Diff multibuffer' },
  { command: '/terminal', description: 'Open Integrated Terminal (PTY)' },
  { command: '/preview', description: 'Open Live Preview panel' },
  { command: '/fleet', description: 'Open Agent Fleet cockpit' },
  { command: '/work', description: 'Navigate to Work & Contracts' },
  { command: '/library', description: 'Navigate to Library (Memory, Knowledge, Skills)' },
  { command: '/personal', description: 'Navigate to Personal Ops' },
  { command: '/places', description: 'Navigate to Places & Phone Node' },
  { command: '/fork', description: 'Fork current session into a new branch' },
  { command: '/export', description: 'Export session as redacted Markdown' },
  { command: '/settings', description: 'Open Settings modal (or use Ctrl+K for all actions)' },
];

export async function retryFailedTurn(params: {
  readonly client: Pick<GoodVibesClient, 'call' | 'loadSessionDetail'>;
  readonly sessionId: string;
  readonly messages: readonly MessageRecord[];
  readonly shouldContinue?: (() => boolean) | undefined;
  readonly shouldContinueAfterRewind?: (() => boolean) | undefined;
}): Promise<boolean> {
  const { client, sessionId, messages, shouldContinue, shouldContinueAfterRewind } = params;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const targetUser = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined;
  if (!targetUser) return false;
  if (shouldContinue && !shouldContinue()) return false;
  const beforeUser = lastUserIdx > 0 ? messages[lastUserIdx - 1] : undefined;
  if (beforeUser !== undefined) {
    await client.call('session.rewind', {
      sessionId,
      upToMessageId: beforeUser.id,
    });
  } else {
    await client.call('session.rewind', {
      sessionId,
      clearAll: true,
    });
  }
  const postRewindGuard = shouldContinueAfterRewind ?? shouldContinue;
  if (postRewindGuard && !postRewindGuard()) return false;
  await client.loadSessionDetail(sessionId);
  if (postRewindGuard && !postRewindGuard()) return false;
  await client.call('turn.send', {
    sessionId,
    content: targetUser.content,
    ...(targetUser.attachments && targetUser.attachments.length > 0
      ? { attachments: targetUser.attachments }
      : {}),
  });
  return true;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

export function ChatView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeSession?: SessionRecord | undefined;
  readonly activeProjectName?: string | undefined;
  readonly activeCwd: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly onChangeReasoningEffort: (effort: ReasoningEffort) => void;
  readonly onSlashCommand: (cmd: string) => Promise<boolean>;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onSelectSession: (sessionId: string, opts?: { readonly freshlyCreated?: boolean | undefined }) => void;
  readonly onEnsureSession: () => Promise<string | undefined>;
  readonly onOpenSettings: (section?: SettingsSection) => void;
  readonly onOpenInspectorTab: (tab: InspectorTab) => void;
  readonly turnInjectionsOverride?: readonly TurnInjectionProvenanceRecord[] | undefined;
}) {
  const {
    client,
    state,
    activeSession,
    activeCwd,
    reasoningEffort,
    onChangeReasoningEffort,
    onSlashCommand,
    onNotify,
    onSelectSession,
    onEnsureSession,
    onOpenSettings,
    onOpenInspectorTab,
    turnInjectionsOverride,
  } = props;

  const [composer, setComposer] = useState('');
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const [sentWhileEditingDraft, setSentWhileEditingDraft] = useState<string | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingMsgText, setEditingMsgText] = useState('');
  const [confirmRewind, setConfirmRewind] = useState<{
    readonly msg: MessageRecord;
    readonly sessionId: string;
  } | null>(null);
  const hotkeyCardRef = useRef<HTMLDivElement | null>(null);
  const hotkeyCardObservedVisibleRef = useRef(false);
  const hotkeyApprovalShownAtRef = useRef(0);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [voiceCaptureMode, setVoiceCaptureMode] = useState<'idle' | 'daemon' | 'browser'>('idle');
  const [speakingActive, setSpeakingActive] = useState(false);
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };
  const [compareOpen, setCompareOpen] = useState(false);
  const [lastFailureBySession, setLastFailureBySession] = useState<Record<string, string>>(loadPersistedTurnFailures);
  const [showMemoryProvenance, setShowMemoryProvenance] = useState<boolean>(() => safeGetLocalStorage('gv_show_memory_provenance') === '1');
  const [turnInjectionsState, setTurnInjectionsState] = useState<{
    readonly sessionId: string | undefined;
    readonly records: readonly TurnInjectionProvenanceRecord[];
  }>({ sessionId: undefined, records: [] });
  const [sending, setSending] = useState(false);
  const [wakeEnabled, setWakeEnabled] = useState<boolean>(isWakeEnabledInStorage);
  const [wakePhrase, setWakePhrase] = useState<string>(getStoredWakePhrase);
  const [wakeState, setWakeState] = useState<WakeRuntimeState>('off');
  const [wakeDetail, setWakeDetail] = useState<string | undefined>(undefined);

  useEffect(() => {
    const onWakeChanged = (): void => {
      setWakeEnabled(isWakeEnabledInStorage());
      setWakePhrase(getStoredWakePhrase());
    };
    window.addEventListener('gv-wake-settings-changed', onWakeChanged);
    return () => window.removeEventListener('gv-wake-settings-changed', onWakeChanged);
  }, []);

  useEffect(() => {
    if (!wakeEnabled || !client || state.connection !== 'connected') {
      setWakeState('off');
      setWakeDetail(undefined);
      return;
    }
    let disposed = false;
    const phrases = wakePhrase.trim()
      ? [wakePhrase.trim(), ...DEFAULT_WAKE_PHRASES]
      : DEFAULT_WAKE_PHRASES;
    const ctrl = new WakeWordController({
      phrases,
      onStateChange: (next, detail) => {
        if (disposed) return;
        setWakeState(next);
        setWakeDetail(detail);
      },
      onTranscript: (text) => {
        if (disposed) return;
        setComposer((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
        onNotify(`Wake voice captured: "${text.slice(0, 60)}"`, 'info');
      },
      transcribeAudio: async (audioBase64, mimeType) => {
        const res = await client.call<{ text?: string }>('voice.transcribe', { audioBase64, mimeType });
        return res.text ?? '';
      },
    });
    void ctrl.start();
    return () => {
      disposed = true;
      ctrl.stop();
    };
  }, [wakeEnabled, wakePhrase, client, state.connection, onNotify]);

  useEffect(() => {
    const onToggle = (ev: Event): void => {
      const detail = (ev as CustomEvent<boolean>).detail;
      if (typeof detail === 'boolean') setShowMemoryProvenance(detail);
    };
    window.addEventListener('gv-memory-provenance-changed', onToggle);
    return () => window.removeEventListener('gv-memory-provenance-changed', onToggle);
  }, []);

  // Slash & @file popup keyboard navigation state
  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);

  // In-chat search (Ctrl+F)
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCursor, setSearchCursor] = useState(0);

  const recognitionRef = useRef<{
    onresult: unknown;
    onerror: unknown;
    onend: unknown;
    stop(): void;
  } | null>(null);
  const mediaRecorderRef = useRef<{ recorder: MediaRecorder; stream: MediaStream } | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const voiceStreamRef = useRef<VoiceStreamClient | null>(null);
  const recordingPendingRef = useRef(false);
  const sendInFlightRef = useRef(false);
  const retryingTurnRef = useRef(false);
  const retryGenRef = useRef(0);
  const [retryingTurn, setRetryingTurn] = useState(false);
  const branchActionInFlightRef = useRef(false);
  const branchActionGenRef = useRef(0);
  const [branchActionBusy, setBranchActionBusy] = useState(false);
  const inFlightApprovalIdsRef = useRef<Set<string>>(new Set());
  const unmountedRef = useRef(false);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeSessionIdRef = useRef<string | undefined>(activeSession?.id);
  activeSessionIdRef.current = activeSession?.id;
  const prevSessionIdRef = useRef<string | undefined>(activeSession?.id);
  const editingQueueSessionIdRef = useRef<string | undefined>(undefined);
  const hostGenRef = useRef(0);
  const voiceClientGenRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const msgRefs = useRef<Record<string, HTMLElement | null>>({});

  const stopLocalAudioPlayback = (): void => {
    if (activeAudioRef.current) {
      try {
        activeAudioRef.current.pause();
        activeAudioRef.current.src = '';
      } catch { /* ignore */ }
      activeAudioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }
  };

  const stopBrowserVoiceResources = (): void => {
    voiceClientGenRef.current += 1;
    recordingPendingRef.current = false;
    if (recognitionRef.current) {
      recognitionRef.current.onresult = null;
      recognitionRef.current.onerror = null;
      recognitionRef.current.onend = null;
      try { recognitionRef.current.stop(); } catch { /* ignore */ }
      recognitionRef.current = null;
    }
    if (mediaRecorderRef.current) {
      const { recorder, stream } = mediaRecorderRef.current;
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ }
      for (const t of stream.getTracks()) t.stop();
      mediaRecorderRef.current = null;
    }
    stopLocalAudioPlayback();
  };

  useEffect(() => {
    hostGenRef.current += 1;
    // Tear down any active browser/daemon recording & TTS and clear host-scoped editing state when client switches
    stopBrowserVoiceResources();
    setRecording(false);
    setVoiceCaptureMode('idle');
    setSpeakingActive(false);
    sendInFlightRef.current = false;
    setSending(false);
    retryGenRef.current += 1;
    retryingTurnRef.current = false;
    setRetryingTurn(false);
    branchActionGenRef.current += 1;
    branchActionInFlightRef.current = false;
    setBranchActionBusy(false);
    inFlightApprovalIdsRef.current.clear();
    editingQueueSessionIdRef.current = undefined;
    setEditingQueueId(null);
    setEditingQueueText('');
    setSentWhileEditingDraft(null);
    setEditingMsgId(null);
    setEditingMsgText('');
    setConfirmRewind(null);
    setSearchQuery('');
    setSearchCursor(0);
    if (!client) {
      voiceStreamRef.current?.dispose();
      voiceStreamRef.current = null;
      return undefined;
    }
    const streamClient = new VoiceStreamClient(client, {
      onStopLocalPlayback: stopLocalAudioPlayback,
    });
    voiceStreamRef.current = streamClient;
    return () => {
      stopBrowserVoiceResources();
      streamClient.dispose();
      if (voiceStreamRef.current === streamClient) {
        voiceStreamRef.current = null;
      }
      if (!unmountedRef.current) {
        setRecording(false);
        setVoiceCaptureMode('idle');
        setSpeakingActive(false);
      }
    };
  }, [client]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      sendInFlightRef.current = false;
      branchActionGenRef.current += 1;
      branchActionInFlightRef.current = false;
      stopBrowserVoiceResources();
      voiceStreamRef.current?.dispose();
    };
  }, []);

  // Reset per-session editing/search/draft/rewind state whenever active session changes so drafts,
  // edit buffers, or rewind confirmations from Session A can never leak into Session B.
  useEffect(() => {
    const currentSessionId = activeSession?.id;
    if (prevSessionIdRef.current !== currentSessionId) {
      prevSessionIdRef.current = currentSessionId;
      branchActionGenRef.current += 1;
      branchActionInFlightRef.current = false;
      setBranchActionBusy(false);
      editingQueueSessionIdRef.current = undefined;
      setEditingQueueId(null);
      setEditingQueueText('');
      setSentWhileEditingDraft(null);
      setEditingMsgId(null);
      setEditingMsgText('');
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

  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const pinnedToBottomRef = useRef(true);

  const activeSessionId = activeSession?.id;
  const messages = activeSessionId ? (state.messagesBySession[activeSessionId] ?? []) : [];
  const queued = activeSessionId ? (state.queuedBySession[activeSessionId] ?? []) : [];
  const lastUsage = activeSessionId ? state.lastUsageBySession[activeSessionId] : undefined;
  const isTurnActive = activeSession?.status === 'running' || activeSession?.status === 'waiting_approval';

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
    if (!showMemoryProvenance || !client || state.connection !== 'connected' || !activeSessionId || !completedAssistantTurnsKey) {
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
  }, [turnInjectionsOverride, showMemoryProvenance, client, state.connection, activeSessionId, completedAssistantTurnsKey]);

  const activeTurnInjections =
    turnInjectionsOverride ?? (turnInjectionsState.sessionId === activeSessionId ? turnInjectionsState.records : []);

  // Reconcile persisted failures whenever sessions or messages update (handles completions/deletions while unmounted)
  useEffect(() => {
    const sessionListAuthoritative = state.connection === 'connected' || state.cursor > 0 || state.sessions.length > 0;
    const mergedMessages: Record<string, readonly MessageRecord[]> = activeSessionId
      ? { ...state.messagesBySession, [activeSessionId]: messages }
      : state.messagesBySession;
    setLastFailureBySession((prev) => {
      const { next, changed } = reconcileTurnFailures({
        failures: prev,
        sessions: state.sessions,
        messagesBySession: mergedMessages,
        sessionListAuthoritative,
      });
      if (!changed) return prev;
      savePersistedTurnFailures(next);
      return next;
    });
  }, [activeSessionId, messages, state.sessions, state.messagesBySession, state.connection, state.cursor]);

  // Reconcile queued-message edit if the edited item is dequeued and sent mid-edit
  // (strictly within the SAME session — never treat a session switch as a sent queue item)
  useEffect(() => {
    if (!editingQueueId) return;
    if (editingQueueSessionIdRef.current !== activeSessionId) {
      editingQueueSessionIdRef.current = undefined;
      setEditingQueueId(null);
      setEditingQueueText('');
      return;
    }
    if (!queued.some((item) => item.id === editingQueueId)) {
      const preserved = editingQueueText.trim();
      editingQueueSessionIdRef.current = undefined;
      setEditingQueueId(null);
      if (preserved) {
        setSentWhileEditingDraft(preserved);
      }
    }
  }, [activeSessionId, editingQueueId, editingQueueText, queued]);

  // Full ancestor/descendant lineage for the active session (multi-level forks + cousins)
  const branchSiblings = useMemo(
    () => collectBranchLineage(activeSession, state.sessions),
    [activeSession, state.sessions],
  );

  // In-chat search matches
  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!searchOpen || !q) return [];
    return messages
      .filter((m) => typeof m.content === 'string' && m.content.toLowerCase().includes(q))
      .map((m) => m.id);
  }, [messages, searchOpen, searchQuery]);

  useEffect(() => {
    if (searchMatches.length === 0) {
      setSearchCursor(0);
      return;
    }
    const clamped = searchCursor % searchMatches.length;
    const targetId = searchMatches[clamped];
    if (targetId) {
      msgRefs.current[targetId]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [searchCursor, searchMatches]);

  const lastMsg = messages[messages.length - 1];
  const streamTick = `${messages.length}:${typeof lastMsg?.content === 'string' ? lastMsg.content.length : 0}:${Array.isArray(lastMsg?.tools) ? lastMsg.tools.length : 0}:${typeof lastMsg?.thinking === 'string' ? lastMsg.thinking.length : 0}:${queued.length}`;
  useEffect(() => {
    if (!searchOpen && pinnedToBottomRef.current) {
      scrollEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
  }, [streamTick, searchOpen]);

  const resolveApprovalWithStepUp = async (
    approvalId: string,
    sessionId: string,
    approved: boolean,
    scope?: 'once' | 'session' | 'workspace',
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient || inFlightApprovalIdsRef.current.has(approvalId)) return;
    const reqHostGen = hostGenRef.current;
    const cleanSessionId = sessionId.trim() || undefined;
    inFlightApprovalIdsRef.current.add(approvalId);
    try {
      await callWithStepUp('approval.resolve', {
        approvalId,
        approved,
        ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
        ...(scope ? { scope } : {}),
      });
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
    for (const app of state.approvals) {
      if (app.sessionId === activeSessionId) active.push(app);
      else other.push(app);
    }
    return [...active, ...other];
  }, [activeSessionId, state.approvals]);

  const hotkeyApproval = useMemo(
    () => sortedApprovals.find((x) => x.sessionId === activeSessionId),
    [activeSessionId, sortedApprovals],
  );

  // Track effective user visibility (viewport + foreground tab + focused window + no blocking modal)
  // and arrival grace window for the active hotkey approval card (M1).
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

    let overlayObs: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
      overlayObs = new MutationObserver(() => {
        viewportVisible = isApprovalCardVisibleInViewport(cardEl);
        syncVisibility();
      });
      overlayObs.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['role', 'aria-modal', 'class', 'style', 'hidden', 'inert'],
      });
    }

    return () => {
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
    if (!client || !hotkeyApproval) return;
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
        key: e.key,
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
        graceMs: APPROVAL_HOTKEY_GRACE_MS,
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

  const slashMatches = useMemo(() => {
    const trimmed = composer.trimStart();
    if (!trimmed.startsWith('/') || trimmed.includes('\n')) return [];
    const lower = trimmed.toLowerCase();
    return SLASH_SUGGESTIONS.filter((s) => s.command.startsWith(lower)).slice(0, 7);
  }, [composer]);

  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatches.length, composer]);

  // Detect trailing @file mention token
  const mentionQuery = useMemo(() => {
    const m = /(?:^|\s)@([A-Za-z0-9._/-]*)$/.exec(composer);
    return m ? (m[1] ?? '') : null;
  }, [composer]);

  useEffect(() => {
    if (mentionQuery === null || !client || state.connection !== 'connected') {
      setMentionFiles([]);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void client
        .call<{ files: string[] }>('workspace.files', { cwd: activeCwd || '.', query: mentionQuery, limit: 10 })
        .then((res) => {
          if (cancelled) return;
          setMentionFiles(res.files ?? []);
          setMentionIndex(0);
        })
        .catch(() => {
          if (!cancelled) setMentionFiles([]);
        });
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionQuery, client, state.connection, activeCwd]);

  const applyMention = (filePath: string): void => {
    setComposer((prev) => prev.replace(/(^|\s)@[A-Za-z0-9._/-]*$/, `$1@${filePath} `));
    setMentionFiles([]);
  };

  const ingestFiles = async (fileList: FileList | File[]): Promise<void> => {
    const next: ComposerAttachment[] = [];
    const maxBytes = 8 * 1024 * 1024;
    const maxTotalBytes = 10 * 1024 * 1024;
    let totalBytes = attachments.reduce((sum, a) => sum + a.sizeBytes, 0);
    for (const file of Array.from(fileList).slice(0, 8)) {
      if (file.size > maxBytes) {
        onNotify(`Skipped ${file.name}: exceeds 8 MB attachment limit`, 'error');
        continue;
      }
      if (totalBytes + file.size > maxTotalBytes) {
        onNotify(`Skipped ${file.name}: combined attachments exceed 10 MB limit`, 'error');
        continue;
      }
      totalBytes += file.size;
      const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const isImage = file.type.startsWith('image/');
      const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
      if (isImage || isPdf) {
        const dataBase64 = await readFileAsBase64(file).catch(() => '');
        next.push({
          id,
          name: file.name,
          mimeType: isPdf ? 'application/pdf' : file.type,
          sizeBytes: file.size,
          ...(dataBase64 ? { dataBase64 } : {}),
          textPreview: `[${isPdf ? 'PDF' : 'Image'}: ${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)]`,
        });
      } else {
        const text = await file.text().catch(() => '');
        next.push({ id, name: file.name, mimeType: file.type || 'text/plain', sizeBytes: file.size, textPreview: text.slice(0, 16_000) });
      }
    }
    if (next.length > 0) setAttachments((prev) => [...prev, ...next]);
  };

  const buildOutboundPayload = (): {
    readonly prompt: string;
    readonly wireAttachments: Array<{ readonly id: string; readonly name: string; readonly mimeType: string; readonly sizeBytes: number; readonly dataBase64?: string | undefined }>;
  } => {
    const base = composer.trim();
    const wireAttachments = attachments.map((a) => ({
      id: a.id,
      name: a.name,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      ...(a.dataBase64 ? { dataBase64: a.dataBase64 } : {}),
    }));
    const textBlocks = attachments
      .filter((a) => !a.dataBase64)
      .map((a) => `<attachment name="${a.name}">\n${a.textPreview}\n</attachment>`);
    const prompt = [base, ...textBlocks].filter(Boolean).join('\n\n')
      || (wireAttachments.length > 0 ? `Attached ${wireAttachments.map((a) => a.name).join(', ')}` : '');
    return { prompt, wireAttachments };
  };

  const handleSend = async (steer = false): Promise<void> => {
    const raw = composer.trim();
    if (!client || sending || sendInFlightRef.current) return;
    if (!steer && raw.startsWith('/')) {
      if (raw === '/model') {
        setComposer('');
        setModelPickerOpen(true);
        return;
      }
      const reqClient = client;
      const reqHostGen = hostGenRef.current;
      sendInFlightRef.current = true;
      setSending(true);
      try {
        if (raw === '/export' || raw.startsWith('/export ')) {
          const fmt = raw.includes('json') ? 'json' : 'markdown';
          setComposer('');
          await handleExportSession(fmt);
          return;
        }
        const handled = await onSlashCommand(raw);
        if (unmountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
        if (handled) {
          setComposer('');
          return;
        }
        onNotify(`Unknown command "${raw.split(/\s+/)[0]}". Press Ctrl+K for the Command Palette.`, 'info');
        return;
      } catch (err) {
        if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
          notifyRpcErr(err);
        }
        return;
      } finally {
        if (activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
          sendInFlightRef.current = false;
        }
        if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
          setSending(false);
        }
      }
    }
    const { prompt, wireAttachments } = buildOutboundPayload();
    if (!prompt) return;
    const reqClient = client;
    const reqHostGen = hostGenRef.current;
    const reqSessionId = activeSessionId;
    // Acquire synchronous in-flight lock BEFORE `onEnsureSession()` to prevent double-Enter
    // from creating two sessions and dispatching duplicate turns.
    sendInFlightRef.current = true;
    setSending(true);
    try {
      const sid = await onEnsureSession();
      if (!sid || unmountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
      const isSameTargetSession = (): boolean =>
        reqSessionId !== undefined
          ? activeSessionIdRef.current === reqSessionId
          : (activeSessionIdRef.current === undefined || activeSessionIdRef.current === sid);
      if (steer && isTurnActive) {
        await callWithStepUp('turn.steer', {
          sessionId: sid,
          content: prompt,
          ...(wireAttachments.length > 0 ? { attachments: wireAttachments } : {}),
        });
        if (unmountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
        if (isSameTargetSession()) {
          setComposer('');
          setAttachments([]);
        }
        onNotify('Steered active turn', 'info');
      } else {
        await callWithStepUp('turn.send', {
          sessionId: sid,
          content: prompt,
          ...(wireAttachments.length > 0 ? { attachments: wireAttachments } : {}),
        });
        if (unmountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
        if (isSameTargetSession()) {
          setComposer('');
          setAttachments([]);
        }
      }
    } catch (err) {
      // Preserve composer text and attachments when send/steer fails
      if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
        notifyRpcErr(err);
      }
    } finally {
      if (activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
        sendInFlightRef.current = false;
      }
      if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
        setSending(false);
      }
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files?.length) void ingestFiles(e.dataTransfer.files);
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      void ingestFiles(files);
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>): void => {
    if (e.target.files?.length) void ingestFiles(e.target.files);
    e.target.value = '';
  };

  const bargeInSpeech = async (): Promise<void> => {
    stopLocalAudioPlayback();
    setSpeakingActive(false);
    if (voiceStreamRef.current) {
      await voiceStreamRef.current.bargeInSpoken();
    }
  };

  const startBrowserVoiceInput = (): void => {
    const reqClient = client;
    const voiceGen = voiceClientGenRef.current;
    const isVoiceCurrent = (): boolean =>
      !unmountedRef.current && activeClientRef.current === reqClient && voiceClientGenRef.current === voiceGen;

    type SpeechRecCtor = new () => {
      lang: string;
      interimResults: boolean;
      onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
      onerror: (() => void) | null;
      onend: (() => void) | null;
      start(): void;
      stop(): void;
    };
    const rawSpeechCtor: unknown = Reflect.get(window, 'SpeechRecognition') ?? Reflect.get(window, 'webkitSpeechRecognition');
    const Ctor = typeof rawSpeechCtor === 'function' ? (rawSpeechCtor as SpeechRecCtor) : undefined;
    if (!Ctor) {
      // Real MediaRecorder -> mod-voice `voice.transcribe` STT fallback (works in Linux WebKitGTK & Firefox)
      if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia || !reqClient) {
        onNotify('Microphone STT unavailable in this browser; configure mod-voice in Settings → Voice', 'info');
        return;
      }
      recordingPendingRef.current = true;
      void navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
        if (!isVoiceCurrent() || !recordingPendingRef.current) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        recordingPendingRef.current = false;
        try {
          const mimeType = selectSupportedAudioMimeType();
          const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
          const chunks: Blob[] = [];
          recorder.ondataavailable = (ev) => {
            if (ev.data.size > 0) chunks.push(ev.data);
          };
          recorder.onerror = () => {
            for (const t of stream.getTracks()) t.stop();
            mediaRecorderRef.current = null;
            if (isVoiceCurrent()) {
              setRecording(false);
              setVoiceCaptureMode('idle');
              onNotify('Microphone recording failed', 'error');
            }
          };
          recorder.onstop = () => {
            for (const t of stream.getTracks()) t.stop();
            mediaRecorderRef.current = null;
            if (!isVoiceCurrent()) return;
            setRecording(false);
            setVoiceCaptureMode('idle');
            const effectiveMime = mimeType || recorder.mimeType || 'audio/webm';
            const blob = new Blob(chunks, { type: effectiveMime });
            if (blob.size === 0) return;
            const reader = new FileReader();
            reader.onload = () => {
              if (!isVoiceCurrent()) return;
              const raw = typeof reader.result === 'string' ? reader.result : '';
              const base64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
              if (!base64) return;
              void reqClient.call<{ text: string }>('voice.transcribe', {
                audioBase64: base64,
                mimeType: blob.type || effectiveMime,
              }).then((res) => {
                if (isVoiceCurrent() && res.text?.trim()) {
                  setComposer((prev) => (prev ? `${prev} ${res.text.trim()}` : res.text.trim()));
                  onNotify('Transcribed microphone audio via mod-voice', 'success');
                }
              }).catch((err) => {
                if (isVoiceCurrent()) notifyRpcErr(err);
              });
            };
            reader.readAsDataURL(blob);
          };
          recorder.start();
          mediaRecorderRef.current = { recorder, stream };
          setVoiceCaptureMode('browser');
          setRecording(true);
          onNotify('Recording microphone (click Mic again to transcribe via mod-voice)...', 'info');
        } catch (err) {
          for (const t of stream.getTracks()) t.stop();
          mediaRecorderRef.current = null;
          if (isVoiceCurrent()) {
            setRecording(false);
            setVoiceCaptureMode('idle');
          }
          throw err;
        }
      }).catch((err) => {
        recordingPendingRef.current = false;
        if (isVoiceCurrent()) onNotify(`Microphone access denied: ${errMsg(err)}`, 'error');
      });
      return;
    }
    const rec = new Ctor();
    rec.lang = 'en-US';
    rec.interimResults = false;
    rec.onresult = (ev) => {
      if (!isVoiceCurrent()) return;
      const phrase = ev.results[0]?.[0]?.transcript;
      if (phrase) setComposer((prev) => (prev ? `${prev} ${phrase}` : phrase));
    };
    rec.onerror = () => {
      if (recognitionRef.current === rec) recognitionRef.current = null;
      if (isVoiceCurrent()) {
        setRecording(false);
        setVoiceCaptureMode('idle');
      }
    };
    rec.onend = () => {
      if (recognitionRef.current === rec) recognitionRef.current = null;
      if (isVoiceCurrent()) {
        setRecording(false);
        setVoiceCaptureMode('idle');
      }
    };
    recognitionRef.current = rec;
    setVoiceCaptureMode('browser');
    setRecording(true);
    try {
      rec.start();
    } catch (err) {
      recognitionRef.current = null;
      setRecording(false);
      setVoiceCaptureMode('idle');
      onNotify(errMsg(err), 'error');
    }
  };

  const toggleVoiceInput = (): void => {
    const reqClient = client;
    const voiceGen = voiceClientGenRef.current;
    const isVoiceCurrent = (): boolean =>
      !unmountedRef.current && activeClientRef.current === reqClient && voiceClientGenRef.current === voiceGen;

    // Stop active recording (daemon push-to-talk capture, Web SpeechRecognition, or MediaRecorder STT)
    if (recording || recordingPendingRef.current) {
      recordingPendingRef.current = false;
      if (voiceCaptureMode === 'daemon' && voiceStreamRef.current) {
        const activeStream = voiceStreamRef.current;
        setRecording(false);
        setVoiceCaptureMode('idle');
        void activeStream
          .stopCaptureAndTranscribe()
          .then(({ text, capture }) => {
            if (!isVoiceCurrent()) return;
            if (text) {
              setComposer((prev) => (prev ? `${prev} ${text}` : text));
              onNotify(
                capture?.noiseSuppressed
                  ? 'Transcribed push-to-talk audio (SpeexDSP noise-suppressed)'
                  : 'Transcribed push-to-talk audio via mod-voice',
                'success',
              );
            } else if (capture?.diagnosis?.summary) {
              onNotify(capture.diagnosis.summary, 'error');
            } else if (capture?.isSilent) {
              onNotify('No speech detected during push-to-talk capture', 'info');
            }
          })
          .catch((err) => {
            if (isVoiceCurrent()) notifyRpcErr(err);
          });
        return;
      }
      if (recognitionRef.current) {
        try { recognitionRef.current.stop(); } catch { /* ignore */ }
        recognitionRef.current = null;
      }
      const activeRec = mediaRecorderRef.current;
      if (activeRec) {
        // Let recorder.onstop flush final audio chunk and release stream tracks cleanly
        try {
          if (activeRec.recorder.state !== 'inactive') {
            activeRec.recorder.stop();
          } else {
            for (const t of activeRec.stream.getTracks()) t.stop();
            mediaRecorderRef.current = null;
          }
        } catch {
          for (const t of activeRec.stream.getTracks()) t.stop();
          mediaRecorderRef.current = null;
        }
      }
      setRecording(false);
      setVoiceCaptureMode('idle');
      return;
    }

    // Starting microphone input automatically barges in on active spoken output
    if (speakingActive) {
      void bargeInSpeech();
    }

    if (voiceStreamRef.current && state.connection === 'connected') {
      const activeStream = voiceStreamRef.current;
      recordingPendingRef.current = true;
      void activeStream
        .startCapture({ enableNoiseSuppression: true })
        .then((res) => {
          if (!isVoiceCurrent() || !recordingPendingRef.current || voiceStreamRef.current !== activeStream) {
            if (res.mode === 'daemon') {
              void activeStream.cancelCapture();
            }
            return;
          }
          recordingPendingRef.current = false;
          if (res.mode === 'daemon') {
            setVoiceCaptureMode('daemon');
            setRecording(true);
            onNotify(`Recording via ${res.spec.backend} push-to-talk (click Mic again to transcribe)...`, 'info');
            return;
          }
          startBrowserVoiceInput();
        })
        .catch(() => {
          const wasPending = recordingPendingRef.current;
          recordingPendingRef.current = false;
          if (wasPending && isVoiceCurrent() && voiceStreamRef.current === activeStream) {
            startBrowserVoiceInput();
          }
        });
      return;
    }

    startBrowserVoiceInput();
  };

  const speakMessage = async (text: string): Promise<void> => {
    const reqClient = client;
    const voiceGen = voiceClientGenRef.current;
    const activeStream = voiceStreamRef.current;
    const isVoiceCurrent = (): boolean =>
      !unmountedRef.current && activeClientRef.current === reqClient && voiceClientGenRef.current === voiceGen;

    if (reqClient && activeStream) {
      try {
        const [provRes, voiceRes] = await Promise.all([
          reqClient.call<{ value: unknown }>('settings.get', { key: 'voice.ttsProvider' }).catch(() => ({ value: null })),
          reqClient.call<{ value: unknown }>('settings.get', { key: 'voice.ttsVoice' }).catch(() => ({ value: null })),
        ]);
        if (!isVoiceCurrent() || voiceStreamRef.current !== activeStream) return;
        const ttsProvider = typeof provRes.value === 'string' && provRes.value.trim() ? provRes.value.trim() : undefined;
        const ttsVoice = typeof voiceRes.value === 'string' && voiceRes.value.trim() ? voiceRes.value.trim() : undefined;
        setSpeakingActive(true);
        const result = await activeStream.speakText(text, {
          ...(ttsProvider ? { provider: ttsProvider } : {}),
          ...(ttsVoice ? { voice: ttsVoice } : {}),
        });
        if (!isVoiceCurrent() || voiceStreamRef.current !== activeStream || result.interrupted) {
          if (isVoiceCurrent()) setSpeakingActive(false);
          return;
        }
        if (result.chunks.length > 0) {
          const playGen = activeStream.getSpokenGeneration();
          onNotify(
            result.mode === 'streaming'
              ? `Playing streaming speech (${result.chunks.length} chunk${result.chunks.length === 1 ? '' : 's'})`
              : 'Playing speech via mod-voice TTS',
            'info',
          );
          for (const chunk of result.chunks) {
            if (!isVoiceCurrent() || voiceStreamRef.current !== activeStream || activeStream.getSpokenGeneration() !== playGen) break;
            stopLocalAudioPlayback();
            const audio = new Audio(`data:${chunk.mimeType};base64,${chunk.audioBase64}`);
            activeAudioRef.current = audio;
            await new Promise<void>((resolve) => {
              audio.onended = () => {
                if (activeAudioRef.current === audio) activeAudioRef.current = null;
                resolve();
              };
              audio.onerror = () => {
                if (activeAudioRef.current === audio) activeAudioRef.current = null;
                resolve();
              };
              void audio.play().catch(() => {
                if (activeAudioRef.current === audio) activeAudioRef.current = null;
                resolve();
              });
            });
          }
          if (isVoiceCurrent() && voiceStreamRef.current === activeStream && activeStream.getSpokenGeneration() === playGen) {
            setSpeakingActive(false);
          }
          return;
        }
        setSpeakingActive(false);
      } catch {
        if (isVoiceCurrent()) setSpeakingActive(false);
        // Fallback cleanly to local browser Web Speech API
      }
    }
    if (!isVoiceCurrent()) return;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text.slice(0, 1000));
      utter.onend = () => { if (isVoiceCurrent()) setSpeakingActive(false); };
      utter.onerror = () => { if (isVoiceCurrent()) setSpeakingActive(false); };
      setSpeakingActive(true);
      window.speechSynthesis.speak(utter);
      onNotify('Speaking message via browser TTS', 'info');
    }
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
      });
      if (
        unmountedRef.current
        || activeClientRef.current !== reqClient
        || hostGenRef.current !== reqHostGen
        || activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }
      onSelectSession(forked.id, { freshlyCreated: true });
      onNotify('Forked session from selected message', 'success');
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
      });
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
      onNotify(`Rewound conversation (${res.removedMessages} newer messages removed)`, 'info');
    } catch (err) {
      if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) notifyRpcErr(err);
    }
  };

  const handleEditAndResend = async (msgIndex: number, newText: string): Promise<void> => {
    const reqClient = client;
    const reqSessionId = activeSessionId;
    if (!reqClient || !reqSessionId || !newText.trim() || branchActionInFlightRef.current) return;
    const reqHostGen = hostGenRef.current;
    const reqBranchGen = ++branchActionGenRef.current;
    branchActionInFlightRef.current = true;
    setBranchActionBusy(true);
    try {
      const prevMsg = msgIndex > 0 ? messages[msgIndex - 1] : undefined;
      const rootParentId = activeSession?.parentSessionId ?? reqSessionId;
      let targetBranch: SessionRecord;
      if (prevMsg) {
        // Non-destructive branch fork up to the message BEFORE the edited turn, preserving original branch history
        targetBranch = await callWithStepUp<SessionRecord>('session.fork', {
          sessionId: reqSessionId,
          upToMessageId: prevMsg.id,
          title: `${activeSession?.title ?? 'Chat'} (branch)`,
        });
      } else {
        // First message (index 0): create a sibling branch linked via parentSessionId so Branch Switcher & Compare see it
        targetBranch = await callWithStepUp<SessionRecord>('session.create', {
          projectId: activeSession?.projectId ?? state.projects[0]?.id ?? 'default',
          parentSessionId: rootParentId,
          title: `${activeSession?.title ?? 'Chat'} (branch)`,
          driverId: activeSession?.driverId ?? state.defaultDriver,
          ...(activeSession?.model ? { model: activeSession.model } : {}),
        });
      }
      if (
        unmountedRef.current
        || activeClientRef.current !== reqClient
        || hostGenRef.current !== reqHostGen
        || activeSessionIdRef.current !== reqSessionId
      ) {
        return;
      }
      setEditingMsgId(null);
      onSelectSession(targetBranch.id, { freshlyCreated: true });
      await callWithStepUp('turn.send', { sessionId: targetBranch.id, content: newText.trim() });
      if (unmountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
      onNotify('Branched & re-sent non-destructively (original thread preserved)', 'success');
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
      if (branchActionGenRef.current === reqBranchGen) {
        branchActionInFlightRef.current = false;
        if (!unmountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
          setBranchActionBusy(false);
        }
      }
    }
  };

  const handleRegenerate = async (assistantIndex: number): Promise<void> => {
    if (!client || !activeSessionId || branchActionInFlightRef.current) return;
    // Find nearest preceding user message
    let userIdx = -1;
    for (let i = assistantIndex - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        userIdx = i;
        break;
      }
    }
    if (userIdx === -1) return;
    const prompt = messages[userIdx]!.content;
    await handleEditAndResend(userIdx, prompt);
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
      const retried = await retryFailedTurn({
        client: reqClient,
        sessionId: reqSessionId,
        messages,
        shouldContinue: isStillActiveSession,
        shouldContinueAfterRewind: isSameHost,
      });
      if (retried && isStillActiveSession()) {
        onNotify('Retrying turn…', 'info');
      } else if (retried && !unmountedRef.current && isSameHost()) {
        onNotify('Retrying turn in previous session…', 'info');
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
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `goodvibes-${activeSessionId}.${format === 'json' ? 'json' : 'md'}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onNotify(`Exported redacted ${format.toUpperCase()} transcript`, 'success');
    } catch (err) {
      notifyRpcErr(err);
    }
  };

  // Filter out paused Antigravity from quick-switch unless already active on the current session
  const quickSwitchDrivers = DRIVER_IDS.filter(
    (id) => id !== 'antigravity' || activeSession?.driverId === 'antigravity',
  );

  const greeting = useMemo(() => {
    const hour = new Date().getHours();
    if (hour < 12) return 'Good morning';
    if (hour < 18) return 'Good afternoon';
    return 'Good evening';
  }, []);

  const shortModelLabel = useMemo(() => {
    const raw = activeSession?.model?.trim();
    if (!raw) return 'Select model';
    const slashIdx = raw.lastIndexOf('/');
    return slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;
  }, [activeSession?.model]);

  return (
    <div
      className={`gv-chat-root ${dragging ? 'dragging' : ''}`}
      data-state={messages.length === 0 ? 'new' : 'active'}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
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
                aria-label="Switch conversation branch"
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
            <div className="gv-row" data-chat-search="true" style={{ flex: 1 }}>
              <Search size={13} />
              <input
                autoFocus
                className="gv-input"
                aria-label="Search in conversation"
                style={{ flex: 1, maxWidth: 280 }}
                placeholder="Search in conversation..."
                value={searchQuery}
                onChange={(e) => { setSearchQuery(e.target.value); setSearchCursor(0); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && searchMatches.length > 0) {
                    setSearchCursor((c) => (c + 1) % searchMatches.length);
                  }
                }}
              />
              <span className="gv-muted" style={{ fontSize: 12 }}>
                {searchMatches.length > 0 ? `${(searchCursor % searchMatches.length) + 1}/${searchMatches.length}` : '0 matches'}
              </span>
              {searchMatches.length > 1 && (
                <button type="button" className="gv-btn" onClick={() => setSearchCursor((c) => (c + 1) % searchMatches.length)}>Next</button>
              )}
              <button type="button" className="gv-icon-btn" aria-label="Close conversation search" onClick={() => { setSearchOpen(false); setSearchQuery(''); }}>
                <X size={13} />
              </button>
            </div>
          )}
        </div>
      )}

      <section
        ref={scrollContainerRef}
        className="gv-chat-scroll"
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {(() => {
          const compactionBoundaryIdx = messages.findIndex(
            (m) => m.role === 'system' && /compaction|compacted|summary/i.test(m.content),
          );
          const compactionHandoff = compactionBoundaryIdx >= 0 ? messages[compactionBoundaryIdx]?.content : undefined;
          const compactionCard = (
            <CompactionRestoreCard
              key="compaction-restore-inline"
              client={client}
              sessionId={activeSessionId}
              messageCount={messages.length}
              disabled={isTurnActive}
              handoffText={compactionHandoff}
              onRestored={() => {
                if (activeSessionId && client) {
                  void client.loadSessionDetail(activeSessionId).catch(() => {});
                }
              }}
              onNotify={onNotify}
            />
          );

          if (messages.length === 0) {
            return (
              <>
                {compactionCard}
                <div className="gv-empty-hero">
                  <div className="gv-greeting-row">
                    <span className="gv-hero-gem"><Spark size={26} /></span>
                    <h2 className="gv-greeting-title">{greeting}</h2>
                  </div>
                </div>
              </>
            );
          }

          const sessionListAuthoritative = state.connection === 'connected' || state.cursor > 0 || state.sessions.length > 0;
          const trailingMsg = messages[messages.length - 1];
          const isTrailingCompletedAssistant = trailingMsg?.role === 'assistant' && trailingMsg.deliveryState === 'sent';
          const isActiveSessionMissing = Boolean(
            activeSessionId && sessionListAuthoritative && !state.sessions.some((s) => s.id === activeSessionId),
          );
          const liveFailure = activeSessionId && !isTrailingCompletedAssistant && !isActiveSessionMissing
            ? lastFailureBySession[activeSessionId]
            : undefined;
          const failedTrailing = trailingMsg?.deliveryState === 'failed' ? trailingMsg : undefined;
          const failedTrailingThinking = failedTrailing
            ? (state.thinkingByMessage[failedTrailing.id] ?? failedTrailing.thinking)
            : undefined;
          const failedTrailingDisplay = failedTrailing && failedTrailing.role === 'assistant'
            ? prepareFailedAssistantDisplay({
                message: failedTrailing,
                thinkingText: failedTrailingThinking,
                liveFailure,
              })
            : undefined;
          const failureText = liveFailure ?? failedTrailingDisplay?.extractedError ?? (failedTrailing ? failedTrailing.content || 'Turn failed' : undefined);
          const hasFailureRow = Boolean(!isTurnActive && failureText);

          return (
            <>
              {compactionBoundaryIdx < 0 && compactionCard}
              {messages.map((m, idx) => {
                const isFailedTrailingAssistant = Boolean(
                  hasFailureRow && failedTrailing && m.id === failedTrailing.id && m.role === 'assistant',
                );
                // Suppress trailing failed assistant bubble ONLY when it has no partial text, tools, reasoning, or attachments
                if (isFailedTrailingAssistant && failedTrailingDisplay?.suppressBubble) {
                  return idx === compactionBoundaryIdx ? compactionCard : null;
                }
                const displayContent = isFailedTrailingAssistant && failedTrailingDisplay
                  ? failedTrailingDisplay.displayContent
                  : m.content;
                const thinkingText = state.thinkingByMessage[m.id] ?? m.thinking;
                const isThinkingExpanded = Boolean(expandedThinking[m.id]);
                const isSearchHit = searchMatches.includes(m.id);
                const actionButtons = (
                  <div className="gv-msg-actions">
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title="Copy message"
                      onClick={() => {
                        void safeCopyText(displayContent).then((ok) => {
                          onNotify(
                            ok ? 'Copied message' : 'Clipboard unavailable in this browser context',
                            ok ? 'info' : 'error',
                          );
                        });
                      }}
                    >
                      <Copy size={13} />
                    </button>
                    {m.role === 'user' && (
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Edit & resend"
                        onClick={() => {
                          setEditingMsgId(m.id);
                          setEditingMsgText(m.content);
                        }}
                      >
                        <Pencil size={13} />
                      </button>
                    )}
                    {m.role === 'assistant' && !isTurnActive && (
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Regenerate response"
                        disabled={branchActionBusy}
                        onClick={() => void handleRegenerate(idx)}
                      >
                        <RefreshCw size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title="Fork session from here"
                      disabled={branchActionBusy}
                      onClick={() => void handleForkAt(m)}
                    >
                      <GitBranch size={13} />
                    </button>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title="Rewind conversation to this message"
                      onClick={() => {
                        if (activeSessionId) {
                          setConfirmRewind({ msg: m, sessionId: activeSessionId });
                        }
                      }}
                    >
                      <RotateCcw size={13} />
                    </button>
                    {m.role === 'assistant' && displayContent && (
                      <button type="button" className="gv-icon-btn" title="Speak message" aria-label="Speak message" onClick={() => void speakMessage(displayContent)}>
                        <Volume2 size={13} />
                      </button>
                    )}
                    {m.role === 'assistant' && (
                      <button type="button" className="gv-icon-btn" title="Export session Markdown" aria-label="Export session Markdown" onClick={() => void handleExportSession('markdown')}>
                        <Download size={13} />
                      </button>
                    )}
                  </div>
                );

                const bodyNodes = (
                  <>
                    {/* Live collapsible Thinking / Reasoning block */}
                    {thinkingText && (
                      <div className="gv-thinking-block">
                        <button
                          type="button"
                          className="gv-thinking-head"
                          onClick={() => setExpandedThinking((prev) => ({ ...prev, [m.id]: !prev[m.id] }))}
                        >
                          <span className="gv-row">
                            {isThinkingExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            <Brain size={13} />
                            <span>Reasoning ({thinkingText.length} chars)</span>
                          </span>
                          <span className="gv-pill">{isThinkingExpanded ? 'hide' : 'show'}</span>
                        </button>
                        {isThinkingExpanded && <pre className="gv-thinking-body">{thinkingText}</pre>}
                      </div>
                    )}

                    {/* Attached images/files preview (raster images only; blocks SVG script execution) */}
                    {Array.isArray(m.attachments) && m.attachments.length > 0 && (
                      <div className="gv-row-wrap" style={{ margin: '6px 0' }}>
                        {m.attachments.map((att, attIdx) => {
                          if (!att || typeof att !== 'object') return null;
                          const mime = typeof att.mimeType === 'string' ? att.mimeType.trim() : '';
                          const name = typeof att.name === 'string' && att.name.trim() ? att.name : 'attachment';
                          const key = typeof att.id === 'string' && att.id ? att.id : `att_${attIdx}`;
                          if (isSafeAttachmentImageMime(mime) && typeof att.dataBase64 === 'string' && att.dataBase64) {
                            return (
                              <img
                                key={key}
                                src={`data:${mime};base64,${att.dataBase64}`}
                                alt={name}
                                style={{ maxHeight: 140, borderRadius: 8, border: '1px solid var(--line)' }}
                              />
                            );
                          }
                          if (mime === 'application/pdf') {
                            return <span key={key} className="gv-pill gv-pill-ok"><Paperclip size={11} /> PDF · {name}</span>;
                          }
                          return <span key={key} className="gv-pill"><Paperclip size={11} /> {name}</span>;
                        })}
                      </div>
                    )}

                    {(m.tools ?? []).map((t) => {
                      const isExpanded = Boolean(expandedTools[t.callId]);
                      const durationMs = t.finishedAt ? Math.max(0, t.finishedAt - t.startedAt) : null;
                      return (
                        <div key={t.callId} className={`gv-tool-card ${t.status}`}>
                          <button
                            type="button"
                            className="gv-tool-card-head"
                            onClick={() => setExpandedTools((prev) => ({ ...prev, [t.callId]: !prev[t.callId] }))}
                          >
                            <span className="gv-tool-left">
                              {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                              <span className={`gv-dot ${t.status}`} />
                              <span className="gv-tool-label">{t.label}</span>
                            </span>
                            <span className="gv-tool-right">
                              {durationMs !== null && <span>{durationMs}ms</span>}
                              <span className="gv-pill">{t.status}</span>
                            </span>
                          </button>
                          {isExpanded && (t.detail || t.error) && (
                            <div className="gv-tool-detail">
                              {t.detail && <pre className="gv-code"><AnsiText text={t.detail} /></pre>}
                              {t.error && <div className="gv-text-danger">{t.error}</div>}
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {editingMsgId === m.id ? (
                      <div className="gv-dest-stack" style={{ marginTop: 6 }}>
                        <textarea
                          className="gv-input"
                          rows={3}
                          value={editingMsgText}
                          onChange={(e) => setEditingMsgText(e.target.value)}
                        />
                        <div className="gv-row">
                          <button
                            type="button"
                            className="gv-btn gv-btn-accent"
                            disabled={branchActionBusy}
                            onClick={() => void handleEditAndResend(idx, editingMsgText)}
                          >
                            Save &amp; Resend
                          </button>
                          <button type="button" className="gv-btn" disabled={branchActionBusy} onClick={() => setEditingMsgId(null)}>Cancel</button>
                        </div>
                      </div>
                    ) : (displayContent.trim().length > 0 || m.deliveryState === 'streaming' || m.role === 'user') ? (
                      <div className="gv-markdown">
                        <MarkdownMessage content={displayContent} streaming={m.deliveryState === 'streaming'} />
                        {m.deliveryState === 'streaming' && <span className="gv-streaming-cursor" />}
                      </div>
                    ) : null}

                    {m.role === 'assistant' && m.deliveryState === 'sent' && (
                      <MemoryProvenanceChip
                        client={client}
                        enabled={showMemoryProvenance}
                        content={m.content}
                        turnInjection={matchTurnInjectionForMessage(m, activeTurnInjections)}
                        tools={m.tools}
                        onNotify={onNotify}
                      />
                    )}
                  </>
                );

                return (
                  <div key={m.id} className={`gv-message-wrap ${m.role === 'user' ? 'user-wrap' : ''}`}>
                    <article
                      ref={(el) => { msgRefs.current[m.id] = el; }}
                      className={`gv-message ${m.role} ${isSearchHit ? 'search-match' : ''}`}
                    >
                      {m.role === 'assistant' ? (
                        <>
                          <div className="gv-msg-gutter" aria-hidden="true">
                            <Spark size={16} />
                          </div>
                          <div className="gv-msg-body">
                            {bodyNodes}
                            <div className="gv-message-meta">
                              <span>
                                {m.driverId && m.driverId !== 'native' ? m.driverId : ''}
                                {m.deliveryState !== 'sent' && <span className="gv-pill" style={{ marginLeft: m.driverId && m.driverId !== 'native' ? 6 : 0 }}>{m.deliveryState}</span>}
                              </span>
                              {actionButtons}
                            </div>
                          </div>
                        </>
                      ) : (
                        bodyNodes
                      )}
                    </article>
                    {m.role !== 'assistant' && (
                      <div className="gv-message-meta user-meta">
                        {actionButtons}
                      </div>
                    )}
                    {idx === compactionBoundaryIdx && compactionCard}
                  </div>
                );
              })}
            </>
          );
        })()}
        {(() => {
          const sessionListAuthoritative = state.connection === 'connected' || state.cursor > 0 || state.sessions.length > 0;
          const trailingMsg = messages[messages.length - 1];
          const isTrailingCompletedAssistant = trailingMsg?.role === 'assistant' && trailingMsg.deliveryState === 'sent';
          const isActiveSessionMissing = Boolean(
            activeSessionId && sessionListAuthoritative && !state.sessions.some((s) => s.id === activeSessionId),
          );
          const liveFailure = activeSessionId && !isTrailingCompletedAssistant && !isActiveSessionMissing
            ? lastFailureBySession[activeSessionId]
            : undefined;
          const failedTrailing = trailingMsg?.deliveryState === 'failed' ? trailingMsg : undefined;
          const failedTrailingThinking = failedTrailing
            ? (state.thinkingByMessage[failedTrailing.id] ?? failedTrailing.thinking)
            : undefined;
          const failedTrailingDisplay = failedTrailing && failedTrailing.role === 'assistant'
            ? prepareFailedAssistantDisplay({
                message: failedTrailing,
                thinkingText: failedTrailingThinking,
                liveFailure,
              })
            : undefined;
          const failureText = liveFailure ?? failedTrailingDisplay?.extractedError ?? (failedTrailing ? failedTrailing.content || 'Turn failed' : undefined);
          if (!failureText || isTurnActive) return null;
          return (
            <TurnFailureRow
              errorText={failureText}
              retrying={retryingTurn}
              onRetry={() => void handleRetryFailedTurn()}
              onSwitchModel={() => setModelPickerOpen(true)}
              onSignIn={() => onOpenSettings('providers')}
            />
          );
        })()}
        <div ref={scrollEndRef} />
      </section>

      {sentWhileEditingDraft && (
        <div className="gv-banner-warn" style={{ margin: '0 14px 8px' }} role="status">
          <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span>That queued message was sent while you were editing it. Your edited draft was preserved.</span>
            <div className="gv-row">
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                onClick={() => {
                  setComposer((prev) => (prev.trim() ? `${prev.trim()}\n${sentWhileEditingDraft}` : sentWhileEditingDraft));
                  setSentWhileEditingDraft(null);
                }}
              >
                Move to composer
              </button>
              <button type="button" className="gv-btn" onClick={() => setSentWhileEditingDraft(null)}>
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {sortedApprovals.length > 0 && (
        <section className="gv-approval-tray" aria-label="Pending approvals">
          {sortedApprovals.map((app) => {
            const appSession = state.sessions.find((s) => s.id === app.sessionId);
            const isOtherSession = app.sessionId !== activeSessionId;
            const isHotkeyTarget = hotkeyApproval?.id === app.id;
            return (
              <div
                key={app.id}
                ref={isHotkeyTarget ? hotkeyCardRef : undefined}
                className="gv-approval-card"
                role="alert"
              >
                <div className="gv-approval-head">
                  <strong>Approval Required ({app.riskClass})</strong>
                  <span className="gv-row" style={{ gap: 6 }}>
                    {isOtherSession && (
                      <button type="button" className="gv-pill" onClick={() => onSelectSession(app.sessionId)}>
                        Session: {appSession?.title ?? app.sessionId.slice(0, 10)}
                      </button>
                    )}
                    <span className="gv-pill">{app.toolName}</span>
                  </span>
                </div>
                <div>{app.summary}</div>
                {app.detail && <pre className="gv-code">{app.detail}</pre>}
                <div className="gv-row-wrap">
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, true, 'once')}
                  >
                    {isHotkeyTarget ? 'Approve Once (y)' : 'Approve Once'}
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, true, 'session')}
                  >
                    {isHotkeyTarget ? 'Approve Session (a)' : 'Approve Session'}
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, true, 'workspace')}
                  >
                    {isHotkeyTarget ? 'Approve Workspace (w)' : 'Approve Workspace'}
                  </button>
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    onClick={() => void resolveApprovalWithStepUp(app.id, app.sessionId, false)}
                  >
                    {isHotkeyTarget ? 'Deny (n)' : 'Deny'}
                  </button>
                </div>
              </div>
            );
          })}
        </section>
      )}

      {queued.length > 0 && (
        <section className="gv-queued-tray" aria-label="Queued follow-up messages">
          <div className="gv-row-between">
            <strong>Queued Follow-Ups ({queued.length}) — will run in order</strong>
            <span className="gv-muted" style={{ fontSize: 12 }}>Edit, delete, or press Ctrl+Enter to steer now</span>
          </div>
          {queued.map((item, idx) => {
            const saveQueuedEdit = async (): Promise<void> => {
              if (!activeSessionId || !editingQueueText.trim()) return;
              try {
                await client?.call('queue.edit', {
                  sessionId: activeSessionId,
                  itemId: item.id,
                  content: editingQueueText.trim(),
                });
                setEditingQueueId(null);
              } catch (err) {
                notifyRpcErr(err);
              }
            };
            return (
              <div key={item.id} className="gv-queued-item">
                {editingQueueId === item.id ? (
                  <div className="gv-row" style={{ flex: 1 }}>
                    <input
                      autoFocus
                      className="gv-input"
                      style={{ flex: 1 }}
                      value={editingQueueText}
                      onChange={(e) => setEditingQueueText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void saveQueuedEdit();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditingQueueId(null);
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
                    <button type="button" className="gv-btn" onClick={() => setEditingQueueId(null)}>Cancel</button>
                  </div>
                ) : (
                  <>
                    <span><strong>#{idx + 1}</strong> {item.content}</span>
                    <div className="gv-row">
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={() => {
                          editingQueueSessionIdRef.current = activeSessionId;
                          setEditingQueueId(item.id);
                          setEditingQueueText(item.content);
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="gv-btn gv-btn-danger"
                        onClick={() => activeSessionId && void client?.call('queue.delete', { sessionId: activeSessionId, itemId: item.id }).catch((e) => notifyRpcErr(e))}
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

      <footer className="gv-composer-wrap">
        <WakeBanner
          state={wakeState}
          detail={wakeDetail}
          phrase={wakePhrase}
          onDisable={() => setWakeSettingsInStorage(false)}
        />
        <div className="gv-composer">
          {slashMatches.length > 0 && (
            <div className="gv-slash-popup" role="listbox" aria-label="Slash commands">
              {slashMatches.map((item, i) => (
                <button
                  key={item.command}
                  type="button"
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
            </div>
          )}

          {mentionFiles.length > 0 && slashMatches.length === 0 && (
            <div className="gv-slash-popup" role="listbox" aria-label="Workspace files">
              {mentionFiles.map((filePath, i) => (
                <button
                  key={filePath}
                  type="button"
                  className={`gv-slash-item gv-mention-item ${i === mentionIndex ? 'active' : ''}`}
                  onClick={() => applyMention(filePath)}
                >
                  <code>@{filePath}</code>
                </button>
              ))}
            </div>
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
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            placeholder={
              isTurnActive
                ? 'Type a follow-up (Enter queues, Ctrl+Enter steers)...'
                : messages.length === 0
                  ? 'Ask GoodVibes anything'
                  : 'Reply to GoodVibes'
            }
            value={composer}
            onPaste={handlePaste}
            onChange={(e) => setComposer(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && (slashMatches.length > 0 || mentionFiles.length > 0)) {
                e.preventDefault();
                e.stopPropagation();
                if (mentionFiles.length > 0) setMentionFiles([]);
                if (slashMatches.length > 0) setComposer((c) => (c.startsWith('/') ? '' : c));
                return;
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
              if (mentionFiles.length > 0 && slashMatches.length === 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setMentionIndex((i) => (i + 1) % mentionFiles.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setMentionIndex((i) => (i - 1 + mentionFiles.length) % mentionFiles.length);
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                  e.preventDefault();
                  applyMention(mentionFiles[mentionIndex] ?? mentionFiles[0]!);
                  return;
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
              <button
                type="button"
                className={`gv-icon-btn ${recording ? 'active' : ''}`}
                title="Voice input"
                aria-label="Voice input"
                onClick={toggleVoiceInput}
              >
                {recording ? <MicOff size={15} /> : <Mic size={15} />}
              </button>
              {speakingActive && (
                <button
                  type="button"
                  className="gv-icon-btn active"
                  title="Barge-in / Stop spoken output"
                  aria-label="Interrupt spoken output"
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
              {messages.length > 0 && (
                <button
                  type="button"
                  className="gv-icon-btn"
                  title="Search in conversation (Ctrl+F)"
                  aria-label="Search in conversation"
                  onClick={() => setSearchOpen((v) => !v)}
                >
                  <Search size={14} />
                </button>
              )}
              {lastUsage && (
                <span className="gv-pill" title="Latest turn token & cost usage">
                  {lastUsage.inputTokens.toLocaleString()}in/{lastUsage.outputTokens.toLocaleString()}out
                  {lastUsage.costUsd !== undefined ? ` · $${lastUsage.costUsd.toFixed(4)}` : ''}
                </span>
              )}
            </div>

            <div className="gv-row" style={{ gap: 6 }}>
              <select
                aria-label="Session harness"
                className="gv-composer-harness-select"
                value={activeSession?.driverId ?? state.defaultDriver}
                onChange={(e) => {
                  const nextDriver = e.target.value as DriverId;
                  void (async () => {
                    const sid = activeSessionId ?? await onEnsureSession();
                    if (!sid || !client) return;
                    try {
                      await callWithStepUp('session.update', { sessionId: sid, driverId: nextDriver });
                      await callWithStepUp('settings.set', { key: 'drivers.default', value: nextDriver }).catch(() => {});
                    } catch (err) {
                      notifyRpcErr(err);
                    }
                  })();
                }}
              >
                {quickSwitchDrivers.map((id) => {
                  const st = state.drivers.find((d) => d.id === id);
                  const badge = id === 'antigravity'
                    ? ' (paused)'
                    : st
                      ? ` (${st.installed ? (st.authenticated ? 'ready' : 'unauth') : 'missing'})`
                      : '';
                  return (
                    <option key={id} value={id}>{id}{badge}</option>
                  );
                })}
              </select>
              <button
                type="button"
                className="gv-composer-model-btn"
                title={`Model: ${activeSession?.model || 'Select model'} · Reasoning: ${reasoningEffort}`}
                onClick={() => setModelPickerOpen(true)}
              >
                <span className="gv-truncate" style={{ maxWidth: 165 }}>{shortModelLabel}</span>
                <ChevronDown size={13} />
              </button>
              {isTurnActive && activeSessionId && (
                <>
                  <button
                    type="button"
                    className="gv-btn"
                    style={{ padding: '4px 9px', fontSize: 12 }}
                    disabled={sending || (!composer.trim() && attachments.length === 0)}
                    title="Interrupt active turn and steer immediately (Ctrl+Enter)"
                    onClick={() => void handleSend(true)}
                  >
                    <Zap size={13} /> Steer
                  </button>
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    style={{ padding: '4px 9px', fontSize: 12 }}
                    title="Stop active turn (Esc)"
                    onClick={() => void callWithStepUp('turn.cancel', { sessionId: activeSessionId }).catch(notifyRpcErr)}
                  >
                    <Square size={12} /> Stop
                  </button>
                </>
              )}
              <button
                type="button"
                className="gv-send-circle"
                aria-label={isTurnActive ? 'Queue message' : 'Send message'}
                title={isTurnActive ? 'Queue follow-up (Enter)' : 'Send message (Enter)'}
                disabled={sending || (!composer.trim() && attachments.length === 0)}
                onClick={() => void handleSend(false)}
              >
                <ArrowUp size={16} />
              </button>
            </div>
          </div>
        </div>

        {messages.length === 0 && (
          <div className="gv-suggestions">
            <button
              type="button"
              className="gv-suggestion-chip"
              onClick={() => setComposer('Inspect the working tree and summarize recent changes.')}
            >
              Inspect working tree
            </button>
            <button
              type="button"
              className="gv-suggestion-chip"
              onClick={() => onOpenInspectorTab('git')}
            >
              Review Diff &amp; Worktrees
            </button>
            <button
              type="button"
              className="gv-suggestion-chip"
              onClick={() => onOpenInspectorTab('fleet')}
            >
              Check Agent Fleet
            </button>
            <button
              type="button"
              className="gv-suggestion-chip"
              onClick={() => onOpenSettings('harnesses')}
            >
              Models &amp; Harnesses
            </button>
          </div>
        )}
      </footer>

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
              await callWithStepUp('settings.set', { key: 'model.default', value: model }).catch(() => {});
              onNotify(`Model set to ${model}`, 'success');
            } catch (err) { notifyRpcErr(err); }
          })();
        }}
        onChangeReasoningEffort={onChangeReasoningEffort}
      />

      <BranchCompareDrawer
        open={compareOpen}
        initialMode="chat"
        onClose={() => setCompareOpen(false)}
        client={client}
        activeCwd={activeCwd}
        activeSession={activeSession}
        activeMessages={messages}
        branchSiblings={branchSiblings}
        onSelectSession={onSelectSession}
        onNotify={onNotify}
      />

      <ConfirmDialog
        open={confirmRewind !== null}
        title="Rewind Conversation?"
        message="Remove all messages after the selected point in this conversation? This cannot be undone."
        confirmLabel="Rewind"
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
