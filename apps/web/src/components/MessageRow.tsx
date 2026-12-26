import { Suspense, lazy, memo, useEffect, useState, type ReactNode } from 'react';
import {
  Brain,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  GitBranch,
  Paperclip,
  Pencil,
  RefreshCw,
  RotateCcw,
  Volume2,
} from 'lucide-react';
import { formatElapsed, progressText, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { AttachmentRecord, MessageRecord, SessionNote, ToolActivitySummary } from '@goodvibes/contracts';
import { AnsiText } from '../lib/ansi-renderer.tsx';
import { useActiveClientStore } from '../lib/client-store.ts';
import { detectDocumentKind, type DocumentArtifactKind } from '../lib/document-parsers.ts';
import type { OwnTurnPlace } from '../lib/own-turns.ts';
import { safeCopyText } from '../lib/safe-browser.ts';
import { pdfOfMessage, storedFileOf } from '../lib/shown-pdf.ts';
import { AttachedPicture, attachedPictureType } from './AttachedPicture.tsx';
import { MarkdownMessage } from './MarkdownMessage.tsx';
import {
  MemoryProvenanceChip,
  type TurnInjectionProvenanceRecord,
} from './MemoryProvenanceChip.tsx';
import { ReplyNotes } from './ReplyNotes.tsx';
import { Spark } from './Spark.tsx';

const DocumentArtifactViewer = lazy(() =>
  import('./DocumentArtifactViewer.tsx').then((m) => ({ default: m.DocumentArtifactViewer })),
);
const McpAppFrame = lazy(() =>
  import('./McpAppFrame.tsx').then((m) => ({ default: m.McpAppFrame })),
);
const ProgramServerActions = lazy(() =>
  import('./ProgramServerActions.tsx').then((m) => ({ default: m.ProgramServerActions })),
);

function detectMcpUiResourceUri(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m = /\b(ui:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+)\b/.exec(text);
  const uri = m?.[1]?.trim();
  return uri && !uri.includes('..') ? uri : undefined;
}

function inferMcpServerId(toolName: string): string {
  const trimmed = toolName.trim();
  const colonMatch = /^mcp:([^:]+):/.exec(trimmed);
  if (colonMatch?.[1]) return colonMatch[1];
  const doubleUnderscoreMatch = /^mcp__([^_]+)__/.exec(trimmed);
  if (doubleUnderscoreMatch?.[1]) return doubleUnderscoreMatch[1];
  const singleUnderscoreMatch = /^mcp_([^_]+)_/.exec(trimmed);
  if (singleUnderscoreMatch?.[1]) return singleUnderscoreMatch[1];
  return trimmed;
}

function resolveClientHttpBaseUrl(client: GoodVibesClient | null | undefined): string | undefined {
  const raw = (client?.getActiveRoute?.()?.httpBaseUrl ?? client?.getActiveRoute?.()?.url ?? '').trim();
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol === 'ws:') u.protocol = 'http:';
    else if (u.protocol === 'wss:') u.protocol = 'https:';
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    const cleanPath = u.pathname.replace(/\/ws\/?$/, '').replace(/\/+$/, '');
    return `${u.origin}${cleanPath}`;
  } catch {
    return undefined;
  }
}

/** How long a call has been running, by the second. */
function RunningTime({ since }: { readonly since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.floor((now - since) / 1_000);
  return seconds < 1 ? null : <span>{seconds < 60 ? `${seconds}s` : formatElapsed(seconds * 1_000)}</span>;
}

export interface ToolCallCardProps {
  readonly tool: ToolActivitySummary;
  readonly expanded: boolean;
  readonly onToggle: (callId: string) => void;
  readonly client?: GoodVibesClient | null | undefined;
  readonly sessionId?: string | undefined;
  readonly onNotify?: ((message: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
}

export const ToolCallCard = memo(function ToolCallCard(props: ToolCallCardProps) {
  const { tool, expanded, onToggle, client, sessionId, onNotify } = props;
  const [showMcpApp, setShowMcpApp] = useState(false);
  const durationMs = tool.finishedAt ? Math.max(0, tool.finishedAt - tool.startedAt) : null;
  const mcpUiUri = expanded ? detectMcpUiResourceUri(tool.detail) : undefined;
  const store = useActiveClientStore();
  if (tool.server) {
    return (
      <div className="gv-tool-card">
        <div className="gv-tool-left" style={{ padding: '4px 6px', fontSize: 'var(--text-sm)' }}>
          <span className="gv-dot" />
          <span className="gv-tool-label">{tool.label}</span>
        </div>
        {client && store && sessionId && onNotify && (
          <Suspense fallback={null}>
            <ProgramServerActions client={client} store={store} sessionId={sessionId} server={tool.server} onNotify={onNotify} />
          </Suspense>
        )}
      </div>
    );
  }
  return (
    <div className={`gv-tool-card ${tool.status}`}>
      <button
        type="button"
        className="gv-tool-card-head"
        onClick={() => onToggle(tool.callId)}
      >
        <span className="gv-tool-left">
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className={`gv-dot ${tool.status}`} />
          <span className="gv-tool-label">{tool.label}</span>
        </span>
        <span className="gv-tool-right">
          {durationMs !== null && <span>{formatElapsed(durationMs)}</span>}
          {tool.status === 'running' && <RunningTime since={tool.startedAt} />}
          <span className="gv-pill">{tool.status}</span>
        </span>
      </button>
      {tool.status === 'running' && tool.progress && <div className="gv-tool-progress">{progressText(tool)}</div>}
      {expanded && (tool.detail || tool.error) && (
        <div className="gv-tool-detail">
          {tool.detail && <pre className="gv-code"><AnsiText text={tool.detail} /></pre>}
          {tool.error && <div className="gv-text-danger" style={{ maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{tool.error}</div>}
          {mcpUiUri && (
            <div style={{ marginTop: 6 }}>
              <button
                type="button"
                className="gv-btn"
                onClick={() => setShowMcpApp((v) => !v)}
              >
                {showMcpApp ? 'Hide MCP App UI' : `Open MCP App (${mcpUiUri})`}
              </button>
              {showMcpApp && (
                <Suspense fallback={<div className="gv-card gv-muted">Loading MCP App…</div>}>
                  <McpAppFrame
                    client={client ?? null}
                    serverId={inferMcpServerId(tool.toolName)}
                    resourceUri={mcpUiUri}
                    sessionId={sessionId}
                    httpBaseUrl={resolveClientHttpBaseUrl(client)}
                    onNotify={onNotify}
                  />
                </Suspense>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export interface MessageRowProps {
  readonly message: MessageRecord;
  readonly index: number;
  readonly totalCount: number;
  readonly displayContent: string;
  readonly thinkingText?: string | undefined;
  readonly isThinkingExpanded: boolean;
  readonly expandedTools: Readonly<Record<string, boolean>>;
  readonly isSearchHit: boolean;
  readonly isEditing: boolean;
  readonly editingText: string;
  readonly isTurnActive: boolean;
  /** For a reply of a turn the program began by itself. */
  readonly ownTurn?: OwnTurnPlace | undefined;
  /** The next reply shown goes on with this one. */
  readonly isGoingOn?: boolean | undefined;
  readonly branchActionBusy: boolean;
  readonly showMemoryProvenance: boolean;
  readonly turnInjection?: TurnInjectionProvenanceRecord | undefined;
  /** What GoodVibes had to say about its turn. */
  readonly notes?: readonly SessionNote[] | undefined;
  readonly client: GoodVibesClient | null;
  readonly trailingCompactionCard?: ReactNode | undefined;
  readonly onRegisterRef: (messageId: string, el: HTMLElement | null) => void;
  readonly onToggleThinking: (messageId: string) => void;
  readonly onToggleTool: (callId: string) => void;
  readonly onStartEdit: (messageId: string, content: string) => void;
  readonly onChangeEditingText: (text: string) => void;
  readonly onSaveEdit: (msgIndex: number, newText: string) => void;
  readonly onCancelEdit: () => void;
  readonly onRegenerate: (assistantIndex: number) => void;
  readonly onForkAt: (msg: MessageRecord) => void;
  readonly onRequestRewind: (msg: MessageRecord) => void;
  readonly onSpeak: (text: string) => void;
  readonly onExportMarkdown: () => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const {
    message: m,
    index: idx,
    totalCount,
    displayContent,
    thinkingText,
    isThinkingExpanded,
    expandedTools,
    isSearchHit,
    isEditing,
    editingText,
    isTurnActive,
    ownTurn,
    isGoingOn,
    branchActionBusy,
    showMemoryProvenance,
    turnInjection,
    notes,
    client,
    trailingCompactionCard,
    onRegisterRef,
    onToggleThinking,
    onToggleTool,
    onStartEdit,
    onChangeEditingText,
    onSaveEdit,
    onCancelEdit,
    onRegenerate,
    onForkAt,
    onRequestRewind,
    onSpeak,
    onExportMarkdown,
    onNotify,
  } = props;
  const [openDocAttachment, setOpenDocAttachment] = useState<{
    readonly key: string;
    readonly kind: DocumentArtifactKind;
    readonly name: string;
    readonly attachment: AttachmentRecord;
  } | null>(null);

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
          onClick={() => onStartEdit(m.id, m.content)}
        >
          <Pencil size={13} />
        </button>
      )}
      {m.role === 'assistant' && !isTurnActive && ownTurn?.isAsked !== false && (
        <button
          type="button"
          className="gv-icon-btn"
          title="Regenerate response"
          disabled={branchActionBusy}
          onClick={() => onRegenerate(idx)}
        >
          <RefreshCw size={13} />
        </button>
      )}
      <button
        type="button"
        className="gv-icon-btn"
        title="Fork session from here"
        disabled={branchActionBusy}
        onClick={() => onForkAt(m)}
      >
        <GitBranch size={13} />
      </button>
      <button
        type="button"
        className="gv-icon-btn"
        title="Rewind conversation to this message"
        onClick={() => onRequestRewind(m)}
      >
        <RotateCcw size={13} />
      </button>
      {m.role === 'assistant' && displayContent && (
        <button
          type="button"
          className="gv-icon-btn"
          title="Speak message"
          aria-label="Speak message"
          onClick={() => onSpeak(displayContent)}
        >
          <Volume2 size={13} />
        </button>
      )}
      {m.role === 'assistant' && (
        <button
          type="button"
          className="gv-icon-btn"
          title="Export session Markdown"
          aria-label="Export session Markdown"
          onClick={onExportMarkdown}
        >
          <Download size={13} />
        </button>
      )}
    </div>
  );

  const bodyNodes = (
    <>
      {thinkingText && (
        <div className="gv-thinking-block">
          <button
            type="button"
            className="gv-thinking-head"
            onClick={() => onToggleThinking(m.id)}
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

      {Array.isArray(m.attachments) && m.attachments.length > 0 && (
        <div className="gv-dest-stack" style={{ margin: '6px 0', gap: 6 }}>
          <div className="gv-row-wrap">
            {m.attachments.map((att, attIdx) => {
              if (!att || typeof att !== 'object') return null;
              const mime = typeof att.mimeType === 'string' ? att.mimeType.trim() : '';
              const name = typeof att.name === 'string' && att.name.trim() ? att.name : 'attachment';
              const key = typeof att.id === 'string' && att.id ? att.id : `att_${attIdx}`;
              if (attachedPictureType(att)) {
                return <AttachedPicture key={key} client={client} sessionId={m.sessionId} messageId={m.id} attachment={att} maxHeight={140} />;
              }
              const docKind = detectDocumentKind(mime, name);
              // The service draws the pages of a PDF, so its contents need not be here.
              if (docKind && (att.dataBase64 || att.storedAs || (docKind === 'pdf' && att.dataLeftOut))) {
                const isOpen = openDocAttachment?.key === key;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`gv-pill ${isOpen ? 'gv-pill-ok' : ''}`}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setOpenDocAttachment(isOpen ? null : { key, kind: docKind, name, attachment: att })}
                  >
                    <Paperclip size={11} /> {docKind.toUpperCase()} · {name} ({isOpen ? 'Hide' : 'Preview'})
                  </button>
                );
              }
              if (docKind) {
                return <span key={key} className="gv-pill gv-pill-ok"><Paperclip size={11} /> {docKind.toUpperCase()} · {name}</span>;
              }
              return <span key={key} className="gv-pill"><Paperclip size={11} /> {name}</span>;
            })}
          </div>
          {openDocAttachment && (
            <Suspense fallback={<div className="gv-card gv-muted">Loading {openDocAttachment.kind.toUpperCase()} preview…</div>}>
              <DocumentArtifactViewer
                kind={openDocAttachment.kind}
                title={openDocAttachment.name}
                dataBase64OrUri={openDocAttachment.attachment.dataBase64}
                stored={storedFileOf(client, m.sessionId, m.id, openDocAttachment.attachment)}
                pdf={pdfOfMessage(client, m.sessionId, m.id, openDocAttachment.attachment)}
              />
            </Suspense>
          )}
        </div>
      )}

      {(m.tools ?? []).map((t) => (
        <ToolCallCard
          key={t.callId}
          tool={t}
          expanded={Boolean(expandedTools[t.callId])}
          onToggle={onToggleTool}
          client={client}
          sessionId={m.sessionId}
          onNotify={onNotify}
        />
      ))}

      {isEditing ? (
        <div className="gv-dest-stack" style={{ marginTop: 6 }}>
          <textarea
            className="gv-input"
            rows={3}
            value={editingText}
            onChange={(e) => onChangeEditingText(e.target.value)}
          />
          <div className="gv-row">
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={branchActionBusy}
              onClick={() => onSaveEdit(idx, editingText)}
            >
              Save &amp; Resend
            </button>
            <button type="button" className="gv-btn" disabled={branchActionBusy} onClick={onCancelEdit}>
              Cancel
            </button>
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
          turnInjection={turnInjection}
          tools={m.tools}
          onNotify={onNotify}
        />
      )}
    </>
  );

  return (
    <div
      className={`gv-message-wrap ${m.role === 'user' ? 'user-wrap' : ''} ${ownTurn?.isFolded ? 'gv-folded' : ''}`}
      data-message-index={idx}
    >
      <article
        ref={(el) => onRegisterRef(m.id, el)}
        aria-posinset={idx + 1}
        aria-setsize={totalCount}
        className={`gv-message ${m.role} ${isSearchHit ? 'search-match' : ''}`}
      >
        {m.role === 'assistant' ? (
          <>
            <div className="gv-msg-gutter" aria-hidden="true">
              {!ownTurn?.isFolded && <Spark size={16} />}
            </div>
            <div className="gv-msg-body">
              {bodyNodes}
              {!isGoingOn && <div className="gv-message-meta">
                <span>
                  {m.driverId && m.driverId !== 'native' ? m.driverId : ''}
                  {m.deliveryState !== 'sent' && (
                    <span className="gv-pill" style={{ marginLeft: m.driverId && m.driverId !== 'native' ? 6 : 0 }}>
                      {m.deliveryState}
                    </span>
                  )}
                </span>
                {actionButtons}
              </div>}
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
      <ReplyNotes notes={notes} />
      {trailingCompactionCard}
    </div>
  );
});
