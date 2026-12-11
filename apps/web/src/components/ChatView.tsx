import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  GitBranch,
  Mic,
  MicOff,
  Paperclip,
  RotateCcw,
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

export interface ComposerAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly textPreview: string;
}

interface SlashCommandSuggestion {
  readonly command: string;
  readonly description: string;
}

const SLASH_SUGGESTIONS: readonly SlashCommandSuggestion[] = [
  { command: '/new', description: 'Start a new chat session' },
  { command: '/fork', description: 'Fork current session into a new branch' },
  { command: '/export', description: 'Export session as redacted Markdown' },
  { command: '/mode ', description: 'Switch permission mode (ask, jev-decides, plan, just-vibes, yolo)' },
  { command: '/model ', description: 'Set active model (e.g. anthropic/claude-sonnet-4)' },
  { command: '/work', description: 'Open Work & Contracts view' },
  { command: '/library', description: 'Open Library (Memory, Knowledge, Skills, Templates)' },
  { command: '/personal', description: 'Open Personal Ops (Mail, Calendar, Payments, Home)' },
  { command: '/places', description: 'Open Places & Infrastructure (MCP, Channels, Remote, Secrets)' },
  { command: '/settings', description: 'Open Settings dialog' },
  { command: '/diff', description: 'Open Diff & Git inspector' },
  { command: '/terminal', description: 'Open Integrated PTY terminal' },
  { command: '/preview', description: 'Open Live Preview panel' },
  { command: '/fleet', description: 'Open Agent Fleet cockpit' },
];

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
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [modelInput, setModelInput] = useState(activeSession?.model ?? '');
  const [recording, setRecording] = useState(false);
  const recognitionRef = useRef<{ stop(): void } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      try { recognitionRef.current?.stop(); } catch { /* ignore */ }
      recognitionRef.current = null;
    };
  }, []);

  useEffect(() => {
    setModelInput(activeSession?.model ?? '');
  }, [activeSession?.id, activeSession?.model]);

  const activeSessionId = activeSession?.id;
  const messages = activeSessionId ? (state.messagesBySession[activeSessionId] ?? []) : [];
  const queued = activeSessionId ? (state.queuedBySession[activeSessionId] ?? []) : [];
  const isTurnActive = activeSession?.status === 'running' || activeSession?.status === 'waiting_approval';

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, queued.length]);

  const slashMatches = useMemo(() => {
    const trimmed = composer.trimStart();
    if (!trimmed.startsWith('/') || trimmed.includes('\n')) return [];
    const lower = trimmed.toLowerCase();
    return SLASH_SUGGESTIONS.filter((s) => s.command.startsWith(lower)).slice(0, 7);
  }, [composer]);

  const ingestFiles = async (fileList: FileList | File[]): Promise<void> => {
    const next: ComposerAttachment[] = [];
    for (const file of Array.from(fileList).slice(0, 6)) {
      if (file.size > 512 * 1024) {
        onNotify(`Skipped ${file.name}: exceeds 512 KB attachment limit`, 'error');
        continue;
      }
      const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      if (file.type.startsWith('image/')) {
        next.push({ id, name: file.name, mimeType: file.type, textPreview: `[Image attached: ${file.name} (${Math.round(file.size / 1024)} KB)]` });
      } else {
        const text = await file.text().catch(() => '');
        next.push({ id, name: file.name, mimeType: file.type || 'text/plain', textPreview: text.slice(0, 8000) });
      }
    }
    if (next.length > 0) setAttachments((prev) => [...prev, ...next]);
  };

  const buildOutboundPrompt = (): string => {
    const base = composer.trim();
    if (attachments.length === 0) return base;
    const blocks = attachments.map((a) =>
      a.mimeType.startsWith('image/')
        ? a.textPreview
        : `<attachment name="${a.name}">\n${a.textPreview}\n</attachment>`,
    );
    return [base, ...blocks].filter(Boolean).join('\n\n');
  };

  const handleSend = async (steer = false): Promise<void> => {
    const raw = composer.trim();
    if (!client) return;
    if (!steer && raw.startsWith('/')) {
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
      } catch (err) {
        onNotify(errMsg(err), 'error');
        return;
      }
    }
    const prompt = buildOutboundPrompt();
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
        await client.call('turn.send', { sessionId: sid, content: prompt });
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
      onNotify('Browser speech recognition unavailable; configure mod-voice STT in Places', 'info');
      return;
    }
    if (recording) {
      try { recognitionRef.current?.stop(); } catch { /* ignore */ }
      recognitionRef.current = null;
      setRecording(false);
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

  const speakMessage = (text: string): void => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text.slice(0, 1000));
      window.speechSynthesis.speak(utter);
      onNotify('Speaking message via local TTS', 'info');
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

  return (
    <div
      className={`gv-chat-root ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      <section className="gv-chat-scroll" aria-live="polite">
        {state.approvals.map((app) => (
          <div key={app.id} className="gv-approval-card" role="alert">
            <div className="gv-approval-head">
              <strong>Approval Required ({app.riskClass})</strong>
              <span className="gv-pill">{app.toolName}</span>
            </div>
            <div>{app.summary}</div>
            {app.detail && <pre className="gv-code">{app.detail}</pre>}
            <div className="gv-row-wrap">
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'once' }).catch((e) => onNotify(errMsg(e), 'error'))}
              >
                Approve Once
              </button>
              <button
                type="button"
                className="gv-btn"
                onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'session' }).catch((e) => onNotify(errMsg(e), 'error'))}
              >
                Approve Session
              </button>
              <button
                type="button"
                className="gv-btn"
                onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'workspace' }).catch((e) => onNotify(errMsg(e), 'error'))}
              >
                Approve Workspace
              </button>
              <button
                type="button"
                className="gv-btn gv-btn-danger"
                onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: false }).catch((e) => onNotify(errMsg(e), 'error'))}
              >
                Deny
              </button>
            </div>
          </div>
        ))}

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
          messages.map((m) => (
            <article key={m.id} className={`gv-message ${m.role}`}>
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
                  <button type="button" className="gv-icon-btn" title="Fork session from here" onClick={() => void handleForkAt(m)}>
                    <GitBranch size={13} />
                  </button>
                  <button type="button" className="gv-icon-btn" title="Rewind conversation to this message" onClick={() => void handleRewindTo(m)}>
                    <RotateCcw size={13} />
                  </button>
                  {m.role === 'assistant' && m.content && (
                    <button type="button" className="gv-icon-btn" title="Speak message" onClick={() => speakMessage(m.content)}>
                      <Volume2 size={13} />
                    </button>
                  )}
                  <button type="button" className="gv-icon-btn" title="Export session Markdown" onClick={() => void handleExportSession('markdown')}>
                    <Download size={13} />
                  </button>
                </div>
              </div>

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
            </article>
          ))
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
              {slashMatches.map((item) => (
                <button
                  key={item.command}
                  type="button"
                  className="gv-slash-item"
                  onClick={() => setComposer(item.command)}
                >
                  <code>{item.command.trim()}</code>
                  <span className="gv-muted">{item.description}</span>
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
                ? 'Type a follow-up (Enter queues visibly; Ctrl+Enter steers immediately; / for commands)...'
                : 'Message GoodVibes... (Enter sends, Shift+Enter newline, / for commands, drop files to attach)'
            }
            value={composer}
            onPaste={handlePaste}
            onChange={(e) => setComposer(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Tab' && slashMatches.length > 0) {
                e.preventDefault();
                setComposer(slashMatches[0]!.command);
                return;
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
                title="Attach files"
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
              <select
                aria-label="Session harness"
                className="gv-select"
                value={activeSession?.driverId ?? state.defaultDriver}
                onChange={(e) => {
                  if (!activeSessionId) return;
                  void client?.call('session.update', {
                    sessionId: activeSessionId,
                    driverId: e.target.value as DriverId,
                  }).catch((err) => onNotify(errMsg(err), 'error'));
                }}
              >
                {DRIVER_IDS.map((id) => (
                  <option key={id} value={id}>Harness: {id}</option>
                ))}
              </select>
              <input
                aria-label="Session model"
                className="gv-input"
                style={{ width: 195 }}
                placeholder="provider/model (default)"
                value={modelInput}
                onChange={(e) => setModelInput(e.target.value)}
                onBlur={() => {
                  if (!activeSessionId) return;
                  if (modelInput.trim() !== (activeSession?.model ?? '')) {
                    void client?.call('session.update', {
                      sessionId: activeSessionId,
                      model: modelInput.trim() || null,
                    }).catch((err) => onNotify(errMsg(err), 'error'));
                  }
                }}
              />
              <select
                aria-label="Reasoning effort"
                className="gv-select"
                value={reasoningEffort}
                onChange={(e) => onChangeReasoningEffort(e.target.value as ReasoningEffort)}
              >
                {REASONING_EFFORTS.map((eff) => (
                  <option key={eff} value={eff}>Effort: {eff}</option>
                ))}
              </select>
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
    </div>
  );
}
