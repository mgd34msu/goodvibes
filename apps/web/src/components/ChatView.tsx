import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Brain,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  GitBranch,
  Image as ImageIcon,
  Mic,
  MicOff,
  Paperclip,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Square,
  Volume2,
  X,
  Zap,
} from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  REASONING_EFFORTS,
  type DriverId,
  type MessageRecord,
  type ReasoningEffort,
  type SessionRecord,
} from '@goodvibes/contracts';
import { openExternalUrl } from '../lib/desktop-bridge.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { HighlightedCodeBlock } from '../lib/syntax.tsx';
import { ModelPicker } from './ModelPicker.tsx';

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
  { command: '/model ', description: 'Set active model (e.g. anthropic/claude-sonnet-4)' },
  { command: '/mode ', description: 'Switch permission mode (ask, jev-decides, plan, just-vibes, yolo)' },
  { command: '/diff', description: 'Open Diff & Git inspector' },
  { command: '/fleet', description: 'Open Agent Fleet cockpit' },
  { command: '/fork', description: 'Fork current session into a new branch' },
  { command: '/export', description: 'Export session as redacted Markdown' },
  { command: '/settings', description: 'Open Settings modal (or use Ctrl+K for all actions)' },
];

/** Privacy guard for Markdown images: blocks ALL remote/cross-origin/protocol-relative images until explicitly clicked. */
function MarkdownImage(props: { readonly src?: string | undefined; readonly alt?: string | undefined }) {
  const [loaded, setLoaded] = useState(false);
  const src = props.src?.trim() ?? '';
  if (!src) return null;
  const isInlineDataImage = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(src);
  let isRemote = true;
  let hostLabel = src;
  if (isInlineDataImage) {
    isRemote = false;
  } else if (!src.startsWith('//') && !src.startsWith('\\\\')) {
    try {
      const resolved = new URL(src, window.location.href);
      isRemote = resolved.origin !== window.location.origin;
      hostLabel = resolved.hostname || src;
    } catch {
      isRemote = true;
    }
  } else {
    try {
      const resolved = new URL(`https:${src.replace(/^\\\\/, '//')}`);
      hostLabel = resolved.hostname || src;
    } catch {
      hostLabel = src;
    }
  }
  if (!isRemote || loaded) {
    return (
      <img
        src={src}
        alt={props.alt ?? 'Image'}
        referrerPolicy="no-referrer"
        style={{ maxWidth: '100%', borderRadius: 8, margin: '6px 0' }}
      />
    );
  }
  return (
    <span className="gv-img-guard">
      <ImageIcon size={13} />
      <span>Remote image blocked for privacy ({hostLabel})</span>
      <button type="button" className="gv-btn" style={{ padding: '2px 8px', fontSize: 11 }} onClick={() => setLoaded(true)}>
        Load image
      </button>
    </span>
  );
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
  readonly onOpenSettings: () => void;
  readonly onOpenInspectorTab: (tab: 'fleet' | 'git' | 'terminal' | 'preview') => void;
}) {
  const {
    client,
    state,
    activeSession,
    activeProjectName,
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
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingMsgText, setEditingMsgText] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareTargetId, setCompareTargetId] = useState<string>('');
  const [compareMessages, setCompareMessages] = useState<MessageRecord[]>([]);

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

  // Escape closes Branch Compare modal cleanly without cancelling active turns
  useEffect(() => {
    if (!compareOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setCompareOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [compareOpen]);

  // Ctrl+F opens in-chat search; capture-phase Escape closes search/compare without cancelling active turn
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
      } else if (e.key === 'Escape' && compareOpen) {
        e.preventDefault();
        e.stopPropagation();
        setCompareOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [searchOpen, compareOpen]);

  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const pinnedToBottomRef = useRef(true);

  const activeSessionId = activeSession?.id;
  const messages = activeSessionId ? (state.messagesBySession[activeSessionId] ?? []) : [];
  const queued = activeSessionId ? (state.queuedBySession[activeSessionId] ?? []) : [];
  const lastUsage = activeSessionId ? state.lastUsageBySession[activeSessionId] : undefined;
  const isTurnActive = activeSession?.status === 'running' || activeSession?.status === 'waiting_approval';

  // Branch / fork siblings & children for the active session
  const branchSiblings = useMemo(() => {
    if (!activeSession) return [];
    const rootId = activeSession.parentSessionId ?? activeSession.id;
    const related = state.sessions.filter(
      (s) => s.id === rootId || s.parentSessionId === rootId || s.parentSessionId === activeSession.id,
    );
    return related.length > 1 ? related : [];
  }, [activeSession, state.sessions]);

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
      return;
    }
    const timer = setTimeout(() => {
      void client
        .call<{ files: string[] }>('workspace.files', { cwd: activeCwd || '.', query: mentionQuery, limit: 10 })
        .then((res) => {
          setMentionFiles(res.files ?? []);
          setMentionIndex(0);
        })
        .catch(() => setMentionFiles([]));
    }, 100);
    return () => clearTimeout(timer);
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
    if (!prompt) return;
    const sid = await onEnsureSession();
    if (!sid) return;
    setComposer('');
    setAttachments([]);
    try {
      if (steer && isTurnActive) {
        await client.call('turn.steer', { sessionId: sid, content: prompt });
        onNotify('Steered active turn', 'info');
      } else {
        await client.call('turn.send', {
          sessionId: sid,
          content: prompt,
          ...(wireAttachments.length > 0 ? { attachments: wireAttachments } : {}),
        });
      }
    } catch (err) {
      onNotify(errMsg(err), 'error');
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
          const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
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
            const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
            if (blob.size === 0) return;
            const reader = new FileReader();
            reader.onload = () => {
              if (unmountedRef.current) return;
              const raw = typeof reader.result === 'string' ? reader.result : '';
              const base64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
              if (!base64) return;
              void client.call<{ text: string }>('voice.transcribe', {
                audioBase64: base64,
                mimeType: blob.type || 'audio/webm',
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
        const ttsProvider = typeof provRes.value === 'string' && provRes.value.trim() ? provRes.value.trim() : undefined;
        const ttsVoice = typeof voiceRes.value === 'string' && voiceRes.value.trim() ? voiceRes.value.trim() : undefined;
        const res = await client.call<{ mimeType: string; audioBase64: string }>('voice.synthesize', {
          text: text.slice(0, 1500),
          ...(ttsProvider ? { provider: ttsProvider } : {}),
          ...(ttsVoice ? { voice: ttsVoice } : {}),
        });
        const audio = new Audio(`data:${res.mimeType};base64,${res.audioBase64}`);
        await audio.play();
        onNotify('Playing speech via mod-voice TTS', 'info');
        return;
      } catch {
        // Fallback cleanly to local browser Web Speech API
      }
    }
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

  useEffect(() => {
    if (!compareOpen || !client || !compareTargetId) {
      setCompareMessages([]);
      return;
    }
    void client.call<{ messages: MessageRecord[] }>('session.detail', { sessionId: compareTargetId })
      .then((res) => setCompareMessages(res.messages ?? []))
      .catch(() => setCompareMessages([]));
  }, [compareOpen, compareTargetId, client]);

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

  return (
    <div
      className={`gv-chat-root ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      {/* Branch Switcher & In-Chat Search bar */}
      {(branchSiblings.length > 0 || searchOpen) && (
        <div className="gv-chat-search-bar">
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
                onClick={() => {
                  const other = branchSiblings.find((b) => b.id !== activeSessionId) ?? branchSiblings[0];
                  if (other) setCompareTargetId(other.id);
                  setCompareOpen(true);
                }}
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

        {messages.length === 0 ? (
          <div className="gv-empty-hero">
            <div className="gv-hero-gem">◆</div>
            <h2>How can GoodVibes help?</h2>
            <p className="gv-muted">
              Unified event-sourced streaming across GoodVibes Native and concurrent per-provider CLI harnesses
              {activeProjectName ? ` in ${activeProjectName}` : ''}.
            </p>
            <div className="gv-row-wrap" style={{ justifyContent: 'center' }}>
              <button type="button" className="gv-btn" onClick={() => setComposer('Inspect the working tree and summarize recent changes.')}>
                Inspect working tree
              </button>
              <button type="button" className="gv-btn" onClick={() => onOpenInspectorTab('git')}>
                Review Diff &amp; Worktrees
              </button>
              <button type="button" className="gv-btn" onClick={() => onOpenInspectorTab('fleet')}>
                Check Agent Fleet
              </button>
              <button type="button" className="gv-btn" onClick={onOpenSettings}>
                Configure Models &amp; Harnesses
              </button>
            </div>
          </div>
        ) : (
          messages.map((m, idx) => {
            const thinkingText = state.thinkingByMessage[m.id];
            const isThinkingExpanded = Boolean(expandedThinking[m.id]);
            const isSearchHit = searchMatches.includes(m.id);
            return (
              <article
                key={m.id}
                ref={(el) => { msgRefs.current[m.id] = el; }}
                className={`gv-message ${m.role} ${isSearchHit ? 'search-match' : ''}`}
              >
                <div className="gv-message-meta">
                  <span>
                    <strong>{m.role === 'user' ? 'You' : `GoodVibes${m.driverId ? ` · ${m.driverId}` : ''}`}</strong>
                    {m.deliveryState !== 'sent' && <span className="gv-pill" style={{ marginLeft: 8 }}>{m.deliveryState}</span>}
                  </span>
                  <div className="gv-msg-actions">
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title="Copy message"
                      onClick={() => {
                        void navigator.clipboard.writeText(m.content).catch(() => {});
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
                    {m.role === 'assistant' && m.content && (
                      <button type="button" className="gv-icon-btn" title="Speak message" onClick={() => void speakMessage(m.content)}>
                        <Volume2 size={13} />
                      </button>
                    )}
                    <button type="button" className="gv-icon-btn" title="Export session Markdown" onClick={() => void handleExportSession('markdown')}>
                      <Download size={13} />
                    </button>
                  </div>
                </div>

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

                {/* Attached images/files preview */}
                {(m.attachments ?? []).length > 0 && (
                  <div className="gv-row-wrap" style={{ margin: '6px 0' }}>
                    {m.attachments!.map((att) =>
                      att.mimeType.startsWith('image/') && att.dataBase64 ? (
                        <img
                          key={att.id}
                          src={`data:${att.mimeType};base64,${att.dataBase64}`}
                          alt={att.name}
                          style={{ maxHeight: 140, borderRadius: 8, border: '1px solid var(--border)' }}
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
                          {t.detail && <pre className="gv-code">{t.detail}</pre>}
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
                ) : (
                  <div className="gv-markdown">
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        a({ href, children }) {
                          return (
                            <a
                              href={href}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => {
                                if (href) {
                                  e.preventDefault();
                                  void openExternalUrl(href);
                                }
                              }}
                            >
                              {children}
                            </a>
                          );
                        },
                        img({ src, alt }) {
                          return <MarkdownImage src={src} alt={alt} />;
                        },
                        code({ className, children }) {
                          const raw = String(children ?? '');
                          const isBlock = Boolean(className) || raw.includes('\n');
                          if (!isBlock) return <code className="gv-inline-code">{children}</code>;
                          return <HighlightedCodeBlock code={raw} language={className} />;
                        },
                      }}
                    >
                      {m.content}
                    </ReactMarkdown>
                    {m.deliveryState === 'streaming' && <span className="gv-streaming-cursor" />}
                  </div>
                )}
              </article>
            );
          })
        )}
        <div ref={scrollEndRef} />
      </section>

      {queued.length > 0 && (
        <section className="gv-queued-tray" aria-label="Queued follow-up messages">
          <div className="gv-row-between">
            <strong>Queued Follow-Ups ({queued.length}) — will run in order</strong>
            <span className="gv-muted" style={{ fontSize: 12 }}>Edit, delete, or press Ctrl+Enter to steer now</span>
          </div>
          {queued.map((item, idx) => (
            <div key={item.id} className="gv-queued-item">
              {editingQueueId === item.id ? (
                <div className="gv-row" style={{ flex: 1 }}>
                  <input
                    className="gv-input"
                    style={{ flex: 1 }}
                    value={editingQueueText}
                    onChange={(e) => setEditingQueueText(e.target.value)}
                  />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    onClick={async () => {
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
                    }}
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
          ))}
        </section>
      )}

      <footer className="gv-composer-wrap">
        <div className="gv-composer">
          {slashMatches.length > 0 && (
            <div className="gv-slash-popup" role="listbox" aria-label="Slash commands">
              {slashMatches.map((item, i) => (
                <button
                  key={item.command}
                  type="button"
                  className={`gv-slash-item ${i === slashIndex ? 'active' : ''}`}
                  onClick={() => {
                    if (item.command.endsWith(' ')) {
                      setComposer(item.command);
                    } else if (item.command === '/model') {
                      setComposer('');
                      setModelPickerOpen(true);
                    } else if (item.command === '/export') {
                      setComposer('');
                      void handleExportSession('markdown');
                    } else {
                      setComposer('');
                      void onSlashCommand(item.command).catch((err) => onNotify(errMsg(err), 'error'));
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
                  className={`gv-slash-item ${i === mentionIndex ? 'active' : ''}`}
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
                <span key={att.id} className="gv-pill">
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
                ? 'Type a follow-up (Enter queues visibly; Ctrl+Enter steers immediately; / for commands, @ for files)...'
                : 'Message GoodVibes... (Enter sends, Shift+Enter newline, / for commands, @ for files, drop images/files)'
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
                  if (chosen.endsWith(' ')) {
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
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip size={15} />
              </button>
              <button
                type="button"
                className={`gv-icon-btn ${recording ? 'active' : ''}`}
                title="Voice input"
                onClick={toggleVoiceInput}
              >
                {recording ? <MicOff size={15} /> : <Mic size={15} />}
              </button>
              <button
                type="button"
                className="gv-icon-btn"
                title="Search in conversation (Ctrl+F)"
                onClick={() => setSearchOpen((v) => !v)}
              >
                <Search size={14} />
              </button>
              <select
                aria-label="Session harness"
                className="gv-select"
                value={activeSession?.driverId ?? state.defaultDriver}
                onChange={(e) => {
                  const nextDriver = e.target.value as DriverId;
                  void (async () => {
                    const sid = activeSessionId ?? await onEnsureSession();
                    if (!sid || !client) return;
                    try {
                      await client.call('session.update', { sessionId: sid, driverId: nextDriver });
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
                    <option key={id} value={id}>Harness: {id}{badge}</option>
                  );
                })}
              </select>
              <button
                type="button"
                className="gv-btn"
                title="Open 50-provider Model & Reasoning Picker"
                onClick={() => setModelPickerOpen(true)}
              >
                <Cpu size={13} />
                <span className="gv-mono" style={{ maxWidth: 165 }} >
                  {activeSession?.model || 'Select model'} · {reasoningEffort}
                </span>
              </button>
              {lastUsage && (
                <span className="gv-pill" title="Latest turn token & cost usage">
                  {lastUsage.inputTokens.toLocaleString()}in/{lastUsage.outputTokens.toLocaleString()}out
                  {lastUsage.costUsd !== undefined ? ` · $${lastUsage.costUsd.toFixed(4)}` : ''}
                </span>
              )}
            </div>

            <div className="gv-row">
              {isTurnActive && activeSessionId && (
                <>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={!composer.trim()}
                    title="Interrupt active turn and steer immediately (Ctrl+Enter)"
                    onClick={() => void handleSend(true)}
                  >
                    <Zap size={13} /> Steer
                  </button>
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    title="Stop active turn (Esc)"
                    onClick={() => void client?.call('turn.cancel', { sessionId: activeSessionId }).catch((e) => onNotify(errMsg(e), 'error'))}
                  >
                    <Square size={12} /> Stop
                  </button>
                </>
              )}
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={!composer.trim() && attachments.length === 0}
                onClick={() => void handleSend(false)}
              >
                <Send size={13} /> {isTurnActive ? 'Queue' : 'Send'}
              </button>
            </div>
          </div>
        </div>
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
              onNotify(`Model set to ${model}`, 'success');
            } catch (err) { onNotify(errMsg(err), 'error'); }
          })();
        }}
        onChangeReasoningEffort={onChangeReasoningEffort}
      />

      {compareOpen && (
        <div className="gv-modal-backdrop" onClick={() => setCompareOpen(false)}>
          <div
            className="gv-modal"
            role="dialog"
            aria-label="Compare Conversation Branches"
            style={{ maxWidth: 960, width: '92vw', maxHeight: '84vh', display: 'flex', flexDirection: 'column', gap: 12, padding: 18 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="gv-row-between">
              <div className="gv-row">
                <GitBranch size={16} />
                <strong>Branch Compare</strong>
                <select
                  aria-label="Compare against branch"
                  className="gv-select"
                  value={compareTargetId}
                  onChange={(e) => setCompareTargetId(e.target.value)}
                >
                  {branchSiblings.map((b) => (
                    <option key={b.id} value={b.id}>{b.title} ({b.id.slice(0, 8)})</option>
                  ))}
                </select>
              </div>
              <div className="gv-row">
                {compareTargetId && compareTargetId !== activeSessionId && (
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    onClick={() => {
                      onSelectSession(compareTargetId);
                      setCompareOpen(false);
                    }}
                  >
                    Switch to Compared Branch
                  </button>
                )}
                <button type="button" className="gv-icon-btn" onClick={() => setCompareOpen(false)}><X size={16} /></button>
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, overflowY: 'auto', flex: 1 }}>
              <div className="gv-card" style={{ gap: 8 }}>
                <strong>Current: {activeSession?.title ?? 'Active'} ({messages.length} msgs)</strong>
                {messages.map((m, i) => {
                  const other = compareMessages[i];
                  const diverges = !other || other.role !== m.role || other.content !== m.content;
                  const otherLines = new Set((other?.content ?? '').split('\n'));
                  return (
                    <div
                      key={m.id}
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        border: `1px solid ${diverges ? 'var(--accent, #5ea0ff)' : 'var(--border)'}`,
                        fontSize: 12,
                      }}
                    >
                      <div className="gv-muted" style={{ fontSize: 11 }}>{m.role.toUpperCase()} #{i + 1}{diverges ? ' · differs' : ''}</div>
                      <div style={{ whiteSpace: 'pre-wrap', maxHeight: 340, overflowY: 'auto', fontFamily: 'var(--font-mono, monospace)', fontSize: 11 }}>
                        {m.content.split('\n').map((line, li) => (
                          <div key={li} style={diverges && !otherLines.has(line) ? { background: 'rgba(94, 160, 255, 0.14)' } : undefined}>
                            {line || ' '}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="gv-card" style={{ gap: 8 }}>
                <strong>
                  Compared: {branchSiblings.find((b) => b.id === compareTargetId)?.title ?? 'Target'} ({compareMessages.length} msgs)
                </strong>
                {compareMessages.map((m, i) => {
                  const cur = messages[i];
                  const diverges = !cur || cur.role !== m.role || cur.content !== m.content;
                  const curLines = new Set((cur?.content ?? '').split('\n'));
                  return (
                    <div
                      key={m.id}
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        border: `1px solid ${diverges ? 'var(--accent, #5ea0ff)' : 'var(--border)'}`,
                        fontSize: 12,
                      }}
                    >
                      <div className="gv-muted" style={{ fontSize: 11 }}>{m.role.toUpperCase()} #{i + 1}{diverges ? ' · differs' : ''}</div>
                      <div style={{ whiteSpace: 'pre-wrap', maxHeight: 340, overflowY: 'auto', fontFamily: 'var(--font-mono, monospace)', fontSize: 11 }}>
                        {m.content.split('\n').map((line, li) => (
                          <div key={li} style={diverges && !curLines.has(line) ? { background: 'rgba(80, 200, 120, 0.14)' } : undefined}>
                            {line || ' '}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
