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
  X,
  Zap,
} from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  type DriverId,
  type MessageRecord,
  type ReasoningEffort,
  type SessionRecord,
} from '@goodvibes/contracts';
import { AnsiText } from '../lib/ansi-renderer.tsx';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeGetLocalStorage } from '../lib/safe-browser.ts';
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
import { BranchCompareDrawer, collectBranchLineage } from './BranchCompareDrawer.tsx';
import { CompactionRestoreCard } from './CompactionRestoreCard.tsx';
import { MarkdownMessage, isSafeAttachmentImageMime } from './MarkdownMessage.tsx';
import { MemoryProvenanceChip } from './MemoryProvenanceChip.tsx';
import { ModelPicker } from './ModelPicker.tsx';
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
}): Promise<boolean> {
  const { client, sessionId, messages } = params;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const targetUser = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined;
  if (!targetUser) return false;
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
  await client.loadSessionDetail(sessionId);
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
  readonly onSelectSession: (sessionId: string) => void;
  readonly onEnsureSession: () => Promise<string | undefined>;
  readonly onOpenSettings: (section?: SettingsSection) => void;
  readonly onOpenInspectorTab: (tab: 'fleet' | 'git' | 'terminal' | 'preview') => void;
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
  } = props;

  const [composer, setComposer] = useState('');
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const [sentWhileEditingDraft, setSentWhileEditingDraft] = useState<string | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingMsgText, setEditingMsgText] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [lastFailureBySession, setLastFailureBySession] = useState<Record<string, string>>(loadPersistedTurnFailures);
  const [showMemoryProvenance, setShowMemoryProvenance] = useState<boolean>(() => safeGetLocalStorage('gv_show_memory_provenance') === '1');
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
    const phrases = wakePhrase.trim()
      ? [wakePhrase.trim(), ...DEFAULT_WAKE_PHRASES]
      : DEFAULT_WAKE_PHRASES;
    const ctrl = new WakeWordController({
      phrases,
      onStateChange: (next, detail) => {
        setWakeState(next);
        setWakeDetail(detail);
      },
      onTranscript: (text) => {
        setComposer((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
        onNotify(`Wake voice captured: "${text.slice(0, 60)}"`, 'info');
      },
      transcribeAudio: async (audioBase64, mimeType) => {
        const res = await client.call<{ text?: string }>('voice.transcribe', { audioBase64, mimeType });
        return res.text ?? '';
      },
    });
    void ctrl.start();
    return () => ctrl.stop();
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

  const recognitionRef = useRef<{ stop(): void } | null>(null);
  const mediaRecorderRef = useRef<{ recorder: MediaRecorder; stream: MediaStream } | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const recordingPendingRef = useRef(false);
  const unmountedRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const msgRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      recordingPendingRef.current = false;
      try { recognitionRef.current?.stop(); } catch { /* ignore */ }
      recognitionRef.current = null;
      if (activeAudioRef.current) {
        try {
          activeAudioRef.current.pause();
          activeAudioRef.current.src = '';
        } catch { /* ignore */ }
        activeAudioRef.current = null;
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
    };
  }, []);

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
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
      } else if (e.key === 'Escape' && searchOpen) {
        e.preventDefault();
        e.stopPropagation();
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
  useEffect(() => {
    if (!editingQueueId) return;
    if (!queued.some((item) => item.id === editingQueueId)) {
      const preserved = editingQueueText.trim();
      setEditingQueueId(null);
      if (preserved) {
        setSentWhileEditingDraft(preserved);
      }
    }
  }, [editingQueueId, editingQueueText, queued]);

  // Full ancestor/descendant lineage for the active session (multi-level forks + cousins)
  const branchSiblings = useMemo(
    () => collectBranchLineage(activeSession, state.sessions),
    [activeSession, state.sessions],
  );

  // In-chat search matches
  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!searchOpen || !q) return [];
    return messages.filter((m) => m.content.toLowerCase().includes(q)).map((m) => m.id);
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
  const streamTick = `${messages.length}:${lastMsg?.content.length ?? 0}:${lastMsg?.tools?.length ?? 0}:${lastMsg?.thinking?.length ?? 0}:${queued.length}`;
  useEffect(() => {
    if (!searchOpen && pinnedToBottomRef.current) {
      scrollEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
  }, [streamTick, searchOpen]);

  // Single-key approval shortcuts (y/a/w/n) when not focused inside an input and an approval is pending
  useEffect(() => {
    if (!client || state.approvals.length === 0) return;
    const onApprovalKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (
        target
        && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('.gv-modal-backdrop')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (!['y', 'a', 'w', 'n'].includes(k)) return;
      const app = state.approvals.find((x) => x.sessionId === activeSessionId);
      if (!app) return;
      e.preventDefault();
      const scope = k === 'a' ? 'session' : k === 'w' ? 'workspace' : 'once';
      void client.call('approval.resolve', { approvalId: app.id, approved: k !== 'n', scope }).catch((err) => onNotify(errMsg(err), 'error'));
    };
    window.addEventListener('keydown', onApprovalKey);
    return () => window.removeEventListener('keydown', onApprovalKey);
  }, [activeSessionId, client, onNotify, state.approvals]);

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
    if (!client) return;
    if (!steer && raw.startsWith('/')) {
      if (raw === '/model') {
        setComposer('');
        setModelPickerOpen(true);
        return;
      }
      if (raw === '/export' || raw.startsWith('/export ')) {
        const fmt = raw.includes('json') ? 'json' : 'markdown';
        setComposer('');
        await handleExportSession(fmt);
        return;
      }
      try {
        const handled = await onSlashCommand(raw);
        if (handled) {
          setComposer('');
          return;
        }
        onNotify(`Unknown command "${raw.split(/\s+/)[0]}". Press Ctrl+K for the Command Palette.`, 'info');
        return;
      } catch (err) {
        onNotify(errMsg(err), 'error');
        return;
      }
    }
    const { prompt, wireAttachments } = buildOutboundPayload();
    if (!prompt || sending) return;
    const sid = await onEnsureSession();
    if (!sid) return;
    setSending(true);
    try {
      if (steer && isTurnActive) {
        await client.call('turn.steer', {
          sessionId: sid,
          content: prompt,
          ...(wireAttachments.length > 0 ? { attachments: wireAttachments } : {}),
        });
        setComposer('');
        setAttachments([]);
        onNotify('Steered active turn', 'info');
      } else {
        await client.call('turn.send', {
          sessionId: sid,
          content: prompt,
          ...(wireAttachments.length > 0 ? { attachments: wireAttachments } : {}),
        });
        setComposer('');
        setAttachments([]);
      }
    } catch (err) {
      // Preserve composer text and attachments when send/steer fails
      onNotify(errMsg(err), 'error');
    } finally {
      setSending(false);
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

  const toggleVoiceInput = (): void => {
    // Stop active recording (either Web SpeechRecognition or MediaRecorder STT)
    if (recording || recordingPendingRef.current) {
      recordingPendingRef.current = false;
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
      return;
    }

    type SpeechRecCtor = new () => {
      lang: string;
      interimResults: boolean;
      onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
      onerror: (() => void) | null;
      onend: (() => void) | null;
      start(): void;
      stop(): void;
    };
    const w = window as unknown as { SpeechRecognition?: SpeechRecCtor; webkitSpeechRecognition?: SpeechRecCtor };
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Ctor) {
      // Real MediaRecorder -> mod-voice `voice.transcribe` STT fallback (works in Linux WebKitGTK & Firefox)
      if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia || !client) {
        onNotify('Microphone STT unavailable in this browser; configure mod-voice in Settings → Voice', 'info');
        return;
      }
      recordingPendingRef.current = true;
      void navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
        if (unmountedRef.current || !recordingPendingRef.current) {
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
            if (!unmountedRef.current) {
              setRecording(false);
              onNotify('Microphone recording failed', 'error');
            }
          };
          recorder.onstop = () => {
            for (const t of stream.getTracks()) t.stop();
            mediaRecorderRef.current = null;
            if (unmountedRef.current) return;
            setRecording(false);
            const effectiveMime = mimeType || recorder.mimeType || 'audio/webm';
            const blob = new Blob(chunks, { type: effectiveMime });
            if (blob.size === 0) return;
            const reader = new FileReader();
            reader.onload = () => {
              if (unmountedRef.current) return;
              const raw = typeof reader.result === 'string' ? reader.result : '';
              const base64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
              if (!base64) return;
              void client.call<{ text: string }>('voice.transcribe', {
                audioBase64: base64,
                mimeType: blob.type || effectiveMime,
              }).then((res) => {
                if (!unmountedRef.current && res.text?.trim()) {
                  setComposer((prev) => (prev ? `${prev} ${res.text.trim()}` : res.text.trim()));
                  onNotify('Transcribed microphone audio via mod-voice', 'success');
                }
              }).catch((err) => {
                if (!unmountedRef.current) onNotify(errMsg(err), 'error');
              });
            };
            reader.readAsDataURL(blob);
          };
          recorder.start();
          mediaRecorderRef.current = { recorder, stream };
          setRecording(true);
          onNotify('Recording microphone (click Mic again to transcribe via mod-voice)...', 'info');
        } catch (err) {
          for (const t of stream.getTracks()) t.stop();
          mediaRecorderRef.current = null;
          if (!unmountedRef.current) setRecording(false);
          throw err;
        }
      }).catch((err) => {
        recordingPendingRef.current = false;
        if (!unmountedRef.current) onNotify(`Microphone access denied: ${errMsg(err)}`, 'error');
      });
      return;
    }
    const rec = new Ctor();
    rec.lang = 'en-US';
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const phrase = ev.results[0]?.[0]?.transcript;
      if (phrase) setComposer((prev) => (prev ? `${prev} ${phrase}` : phrase));
    };
    rec.onerror = () => {
      recognitionRef.current = null;
      setRecording(false);
    };
    rec.onend = () => {
      recognitionRef.current = null;
      setRecording(false);
    };
    recognitionRef.current = rec;
    setRecording(true);
    try {
      rec.start();
    } catch (err) {
      recognitionRef.current = null;
      setRecording(false);
      onNotify(errMsg(err), 'error');
    }
  };

  const speakMessage = async (text: string): Promise<void> => {
    if (client) {
      try {
        const [provRes, voiceRes] = await Promise.all([
          client.call<{ value: unknown }>('settings.get', { key: 'voice.ttsProvider' }).catch(() => ({ value: null })),
          client.call<{ value: unknown }>('settings.get', { key: 'voice.ttsVoice' }).catch(() => ({ value: null })),
        ]);
        if (unmountedRef.current) return;
        const ttsProvider = typeof provRes.value === 'string' && provRes.value.trim() ? provRes.value.trim() : undefined;
        const ttsVoice = typeof voiceRes.value === 'string' && voiceRes.value.trim() ? voiceRes.value.trim() : undefined;
        const res = await client.call<{ mimeType: string; audioBase64: string }>('voice.synthesize', {
          text: text.slice(0, 1500),
          ...(ttsProvider ? { provider: ttsProvider } : {}),
          ...(ttsVoice ? { voice: ttsVoice } : {}),
        });
        if (unmountedRef.current) return;
        if (activeAudioRef.current) {
          try {
            activeAudioRef.current.pause();
            activeAudioRef.current.src = '';
          } catch { /* ignore */ }
          activeAudioRef.current = null;
        }
        const audio = new Audio(`data:${res.mimeType};base64,${res.audioBase64}`);
        activeAudioRef.current = audio;
        audio.onended = () => {
          if (activeAudioRef.current === audio) activeAudioRef.current = null;
        };
        await audio.play();
        if (!unmountedRef.current) {
          onNotify('Playing speech via mod-voice TTS', 'info');
        }
        return;
      } catch {
        // Fallback cleanly to local browser Web Speech API
      }
    }
    if (unmountedRef.current) return;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text.slice(0, 1000));
      window.speechSynthesis.speak(utter);
      onNotify('Speaking message via browser TTS', 'info');
    }
  };

  const handleForkAt = async (msg: MessageRecord): Promise<void> => {
    if (!client || !activeSessionId) return;
    try {
      const forked = await client.call<SessionRecord>('session.fork', {
        sessionId: activeSessionId,
        upToMessageId: msg.id,
        title: `${activeSession?.title ?? 'Chat'} (fork)`,
      });
      onSelectSession(forked.id);
      onNotify('Forked session from selected message', 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleRewindTo = async (msg: MessageRecord): Promise<void> => {
    if (!client || !activeSessionId) return;
    try {
      const res = await client.call<{ removedMessages: number }>('session.rewind', {
        sessionId: activeSessionId,
        upToMessageId: msg.id,
      });
      await client.loadSessionDetail(activeSessionId);
      setLastFailureBySession((prev) => {
        if (!(activeSessionId in prev)) return prev;
        const next = { ...prev };
        delete next[activeSessionId];
        savePersistedTurnFailures(next);
        return next;
      });
      onNotify(`Rewound conversation (${res.removedMessages} newer messages removed)`, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleEditAndResend = async (msgIndex: number, newText: string): Promise<void> => {
    if (!client || !activeSessionId || !newText.trim()) return;
    try {
      const prevMsg = msgIndex > 0 ? messages[msgIndex - 1] : undefined;
      const rootParentId = activeSession?.parentSessionId ?? activeSessionId;
      let targetBranch: SessionRecord;
      if (prevMsg) {
        // Non-destructive branch fork up to the message BEFORE the edited turn, preserving original branch history
        targetBranch = await client.call<SessionRecord>('session.fork', {
          sessionId: activeSessionId,
          upToMessageId: prevMsg.id,
          title: `${activeSession?.title ?? 'Chat'} (branch)`,
        });
      } else {
        // First message (index 0): create a sibling branch linked via parentSessionId so Branch Switcher & Compare see it
        targetBranch = await client.call<SessionRecord>('session.create', {
          projectId: activeSession?.projectId ?? state.projects[0]?.id ?? 'default',
          parentSessionId: rootParentId,
          title: `${activeSession?.title ?? 'Chat'} (branch)`,
          driverId: activeSession?.driverId ?? state.defaultDriver,
          ...(activeSession?.model ? { model: activeSession.model } : {}),
        });
      }
      setEditingMsgId(null);
      onSelectSession(targetBranch.id);
      await client.call('turn.send', { sessionId: targetBranch.id, content: newText.trim() });
      onNotify('Branched & re-sent non-destructively (original thread preserved)', 'success');
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  const handleRegenerate = async (assistantIndex: number): Promise<void> => {
    if (!client || !activeSessionId) return;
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
    if (!client || !activeSessionId) return;
    try {
      const retried = await retryFailedTurn({
        client,
        sessionId: activeSessionId,
        messages,
      });
      if (retried) {
        onNotify('Retrying turn…', 'info');
      }
    } catch (err) {
      onNotify(errMsg(err), 'error');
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
      onNotify(err instanceof Error ? err.message : String(err), 'error');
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
            <div className="gv-row" style={{ flex: 1 }}>
              <Search size={13} />
              <input
                autoFocus
                className="gv-input"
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
              <button type="button" className="gv-icon-btn" onClick={() => { setSearchOpen(false); setSearchQuery(''); }}>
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
        {state.approvals.map((app) => {
          const appSession = state.sessions.find((s) => s.id === app.sessionId);
          const isOtherSession = app.sessionId !== activeSessionId;
          return (
          <div key={app.id} className="gv-approval-card" role="alert">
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
                onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'once' }).catch((e) => onNotify(errMsg(e), 'error'))}
              >
                Approve Once (y)
              </button>
              <button
                type="button"
                className="gv-btn"
                onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'session' }).catch((e) => onNotify(errMsg(e), 'error'))}
              >
                Approve Session (a)
              </button>
              <button
                type="button"
                className="gv-btn"
                onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'workspace' }).catch((e) => onNotify(errMsg(e), 'error'))}
              >
                Approve Workspace (w)
              </button>
              <button
                type="button"
                className="gv-btn gv-btn-danger"
                onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: false }).catch((e) => onNotify(errMsg(e), 'error'))}
              >
                Deny (n)
              </button>
            </div>
          </div>
          );
        })}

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
                        void navigator.clipboard.writeText(displayContent).catch(() => {});
                        onNotify('Copied message', 'info');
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
                        onClick={() => void handleRegenerate(idx)}
                      >
                        <RefreshCw size={13} />
                      </button>
                    )}
                    <button type="button" className="gv-icon-btn" title="Fork session from here" onClick={() => void handleForkAt(m)}>
                      <GitBranch size={13} />
                    </button>
                    <button type="button" className="gv-icon-btn" title="Rewind conversation to this message" onClick={() => void handleRewindTo(m)}>
                      <RotateCcw size={13} />
                    </button>
                    {m.role === 'assistant' && displayContent && (
                      <button type="button" className="gv-icon-btn" title="Speak message" onClick={() => void speakMessage(displayContent)}>
                        <Volume2 size={13} />
                      </button>
                    )}
                    {m.role === 'assistant' && (
                      <button type="button" className="gv-icon-btn" title="Export session Markdown" onClick={() => void handleExportSession('markdown')}>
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
                    {(m.attachments ?? []).length > 0 && (
                      <div className="gv-row-wrap" style={{ margin: '6px 0' }}>
                        {m.attachments!.map((att) =>
                          isSafeAttachmentImageMime(att.mimeType) && att.dataBase64 ? (
                            <img
                              key={att.id}
                              src={`data:${att.mimeType};base64,${att.dataBase64}`}
                              alt={att.name}
                              style={{ maxHeight: 140, borderRadius: 8, border: '1px solid var(--line)' }}
                            />
                          ) : att.mimeType === 'application/pdf' ? (
                            <span key={att.id} className="gv-pill gv-pill-ok"><Paperclip size={11} /> PDF · {att.name}</span>
                          ) : (
                            <span key={att.id} className="gv-pill"><Paperclip size={11} /> {att.name}</span>
                          ),
                        )}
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
                          <button type="button" className="gv-btn gv-btn-accent" onClick={() => void handleEditAndResend(idx, editingMsgText)}>
                            Save &amp; Resend
                          </button>
                          <button type="button" className="gv-btn" onClick={() => setEditingMsgId(null)}>Cancel</button>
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
                onNotify(errMsg(err), 'error');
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
                          setEditingQueueId(item.id);
                          setEditingQueueText(item.content);
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="gv-btn gv-btn-danger"
                        onClick={() => activeSessionId && void client?.call('queue.delete', { sessionId: activeSessionId, itemId: item.id }).catch((e) => onNotify(errMsg(e), 'error'))}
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
                      void onSlashCommand(item.command.trim()).catch((err) => onNotify(errMsg(err), 'error'));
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
                      void onSlashCommand(chosen).catch((err) => onNotify(errMsg(err), 'error'));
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
                      await client.call('session.update', { sessionId: sid, driverId: nextDriver });
                      await client.call('settings.set', { key: 'drivers.default', value: nextDriver }).catch(() => {});
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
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
                    onClick={() => void client?.call('turn.cancel', { sessionId: activeSessionId }).catch((e) => onNotify(errMsg(e), 'error'))}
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
              await client.call('session.update', { sessionId: sid, model });
              await client.call('settings.set', { key: 'model.default', value: model }).catch(() => {});
              onNotify(`Model set to ${model}`, 'success');
            } catch (err) { onNotify(errMsg(err), 'error'); }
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
    </div>
  );
}
