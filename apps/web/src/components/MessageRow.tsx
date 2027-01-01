import { Fragment, Suspense, memo, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import {
  AppWindow,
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
import { agentAtWork, beganAt, formatElapsed, progressText, workWord, type GoodVibesClient, type KnownAgent } from '@goodvibes/client-runtime';
import { callLine, didNotHappen } from '@goodvibes/client-runtime/tool-call-text';
import { openStep, PROGRAM_NAMES, type AttachmentRecord, type FileInMessage, type MessageRecord, type OutputInMessage, type SessionNote, type ToolActivitySummary } from '@goodvibes/contracts';
import { usesBrowser } from '@goodvibes/contracts/browser-view';
import { sentParts } from '@goodvibes/contracts/message-files';
import { agentNameIn, callIn, callWord, endWord, isWaitForAgent } from '@goodvibes/contracts/message-parts';
import { useActiveClientStore, useClientStore, type ClientStore } from '../lib/client-store.ts';
import { safeCopyText } from '../lib/copy-text.ts';
import { detectDocumentKind, type DocumentArtifactKind } from '../lib/document-kind.ts';
import { lazy } from '../lib/lazy-part.ts';
import { linesIn } from '../lib/line-count.ts';
import type { OwnTurnPlace } from '../lib/unprompted-turns.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { inOrder, thinkingLine, withoutRepeats, wordsOf } from '../lib/reply-order.ts';
import { WithFullRights } from '../lib/rights.ts';
import { useServiceNow } from '../lib/service-clock.ts';
import { BrowserHere, showBrowser } from '../lib/browser-panel-state.ts';
import { pdfOfMessage, storedFileOf } from '../lib/pdf-viewer-state.ts';
import { AboutLine, ChatFace, DayLine } from './AssistantRows.tsx';
import { AttachedPicture, attachedPictureType } from './AttachedPicture.tsx';
import { ToolCallText } from './ToolCallText.tsx';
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
const ToolOutput = lazy(() => import('./ToolOutput.tsx').then((m) => ({ default: m.ToolOutput })));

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
function RunningTime({ client, since }: { readonly client: GoodVibesClient | null | undefined; readonly since: number }) {
  const seconds = Math.floor((useServiceNow(client) - since) / 1_000);
  return seconds < 1 ? null : <span>{seconds < 60 ? `${seconds}s` : formatElapsed(seconds * 1_000)}</span>;
}

export interface ToolCallCardProps {
  readonly tool: ToolActivitySummary;
  /** So was the reply it belongs to. */
  readonly isCutOff?: boolean | undefined;
  readonly expanded: boolean;
  readonly onToggle: (callId: string) => void;
  readonly client?: GoodVibesClient | null | undefined;
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly onNotify?: ((message: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
  /** The agent it started or waited for, as long as that one is at work. */
  readonly agent?: KnownAgent | undefined;
  /** The user has not answered yet whether it may run. */
  readonly isWaiting?: boolean | undefined;
}

/** The row of a call that runs, or that starts an agent or waits for one: it says what it waits for, and how the agent is getting on. */
function LiveCallCard({ store, sessionId, ...card }: ToolCallCardProps & { readonly store: ClientStore; readonly sessionId: string }) {
  const { callId, label, status } = card.tool;
  const agent = useClientStore(store, (state) => (agentNameIn(label) === undefined ? undefined : agentAtWork(state, sessionId, label)));
  const isWaiting = useClientStore(store, ({ approvals }) =>
    status === 'running' && approvals.some((asked) => asked.callId === callId && asked.sessionId === sessionId));
  return <ToolCallCard {...card} sessionId={sessionId} agent={agent} isWaiting={isWaiting} />;
}

/** The word below a reply that is being written. */
function LiveWord({ store, sessionId }: { readonly store: ClientStore; readonly sessionId: string }) {
  const isWaiting = useClientStore(store, ({ approvals }) => approvals.some((asked) => asked.sessionId === sessionId));
  return <span className="gv-pill">{isWaiting ? 'waits for you' : 'running'}</span>;
}

export const ToolCallCard = memo(function ToolCallCard(props: ToolCallCardProps) {
  const { tool, expanded, onToggle, client, sessionId, turnId, onNotify, isWaiting } = props;
  const openEnd = openStep(tool);
  // The row of a wait that was ended doesn't go on with its agent.
  const agent = openEnd ? undefined : props.agent;
  const [page, setPage] = useState<'closed' | 'open' | 'closing'>('closed');
  const hidePage = useCallback(() => setPage('closed'), []);
  // The time of a call that starts an agent is only what the start took.
  const isAgentStart = agentNameIn(tool.label) !== undefined && !isWaitForAgent(tool.label);
  const durationMs = tool.finishedAt && !agent && !isAgentStart ? Math.max(0, tool.finishedAt - tool.startedAt) : null;
  const work = agent && workWord(agent);
  const awayOn = work === 'out of reach' ? agent?.machine?.name : undefined;
  const status = agent && awayOn === undefined ? 'running' : tool.status;
  // A row of an earlier version names its page in the text alone.
  const hasPage = tool.page !== undefined || page !== 'closed' || (expanded && /\bui:\/\/\w/.test(tool.detail ?? ''));
  const store = useActiveClientStore();
  const isOutputKept = tool.output !== undefined && tool.output.lines > 0;
  const words = <ToolCallText detail={tool.detail} error={tool.error} />;
  if (tool.server) {
    return (
      <div className="gv-tool-card">
        <div className="gv-tool-left" style={{ padding: '4px 6px', fontSize: 'var(--text-sm)' }}>
          <span className="gv-dot" />
          <span className="gv-tool-label">{tool.label}</span>
        </div>
        {client && store && sessionId && onNotify && (
          <WithFullRights>
            <Suspense fallback={null}>
              <ProgramServerActions client={client} store={store} sessionId={sessionId} server={tool.server} onNotify={onNotify} />
            </Suspense>
          </WithFullRights>
        )}
      </div>
    );
  }
  return (
    <div className={`gv-tool-card ${status}`}>
      <button
        type="button"
        className="gv-tool-card-head"
        onClick={() => onToggle(tool.callId)}
      >
        <span className="gv-tool-left">
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className={`gv-dot ${openEnd || isWaiting ? '' : status}`} />
          <span className="gv-tool-label">
            {callLine(tool.toolName, tool.label, isWaiting || didNotHappen(tool) ? 'not begun' : status === 'running' || openEnd ? 'running' : 'over')}
          </span>
        </span>
        <span className="gv-tool-right">
          {durationMs !== null && <span>{formatElapsed(durationMs)}</span>}
          {status === 'running' && !isWaiting && <RunningTime client={client} since={agent ? beganAt(agent) : tool.startedAt} />}
          <span className="gv-pill" title={awayOn && `It works on ${awayOn}, which can't be reached now`}>{isWaiting ? 'waits for you' : work ?? openEnd ?? callWord(tool, tool.isCutOff ?? props.isCutOff)}</span>
        </span>
      </button>
      {tool.status === 'running' && tool.progress && <div className="gv-tool-progress">{progressText(tool)}</div>}
      {expanded && (tool.detail || tool.error || isOutputKept) && (
        <div className="gv-tool-detail">
          {client && sessionId && turnId && tool.output && isOutputKept
            ? <Suspense fallback={words}><ToolOutput client={client} sessionId={sessionId} turnId={turnId} tool={tool} info={tool.output} /></Suspense>
            : words}
        </div>
      )}
      {hasPage && turnId && (
        <WithFullRights>
          <div className="gv-tool-detail">
            <button type="button" className="gv-btn" style={{ alignSelf: 'flex-start' }} disabled={page === 'closing'} onClick={() => setPage(page === 'open' ? 'closing' : 'open')}>
              <AppWindow size={12} /> {page === 'closed' ? 'Show the page' : 'Hide the page'}
            </button>
            {page !== 'closed' && (
              <Suspense fallback={<div className="gv-muted">Loading the page…</div>}>
                <McpAppFrame
                  client={client ?? null}
                  page={tool.page}
                  sessionId={sessionId}
                  call={{ turnId, callId: tool.callId, status: tool.status }}
                  httpBaseUrl={resolveClientHttpBaseUrl(client)}
                  isClosing={page === 'closing'}
                  onClosed={hidePage}
                />
              </Suspense>
            )}
          </div>
        </WithFullRights>
      )}
    </div>
  );
});

/** Below the last step of the chat in the browser: leads to the page, as long as the agent has one open. */
function ShowBrowser({ message: { id, sessionId } }: { readonly message: MessageRecord }) {
  const here = useContext(BrowserHere);
  if (here?.messageId !== id) return null;
  if (here.isGone !== undefined) return <div className="gv-muted" style={{ margin: '4px 0 6px 6px', fontSize: 'var(--text-sm)' }}>{here.isGone}</div>;
  return (
    <button
      type="button"
      className={`gv-btn ${here.isAsked ? 'gv-btn-accent' : ''}`}
      style={{ alignSelf: 'flex-start', margin: '4px 0 6px 6px' }}
      onClick={() => showBrowser(sessionId)}
    >
      <AppWindow size={13} /> {here.isAsked ? 'Open the Browser' : 'Show the Browser'}
    </button>
  );
}

/** What a command that was typed with `!` in the terminal before a message has put out. It went to the agent with it. */
function CommandOutput({ name, of: { command, exit, output } }: { readonly name: string; readonly of: OutputInMessage }) {
  const [isOpen, setOpen] = usePlaceState(`fold.output ${name}`, false);
  return (
    <details open={isOpen} onToggle={(event) => setOpen(event.currentTarget.open)} style={{ marginTop: 6 }}>
      <summary className="gv-muted" style={{ cursor: 'pointer', fontSize: 'var(--text-xs)', overflowWrap: 'anywhere' }}>
        Output of !{command}{exit !== '0' && ` (${/^-?\d+$/.test(exit) ? 'exit ' : ''}${exit})`}
      </summary>
      <pre className="gv-code" style={{ maxHeight: 320, overflow: 'auto', overflowWrap: 'anywhere' }}>{output || 'It put out nothing.'}</pre>
    </details>
  );
}

/** The files that are named in a message with an `@`: those whose text went along, and why others didn't. Attached ones stand above it. */
function NamedFiles({ files }: { readonly files: readonly FileInMessage[] }) {
  const isAlong = ({ isAttached, missing }: FileInMessage): boolean => !isAttached && missing === undefined;
  if (files.every(({ isAttached }) => isAttached)) return null;
  return (
    <div className="gv-dest-stack" style={{ marginTop: 6, gap: 6, maxHeight: 200, overflowY: 'auto', overflowWrap: 'anywhere' }}>
      {files.some(isAlong) && (
        <div className="gv-row-wrap">
          {files.filter(isAlong).map(({ name, isCut }, i) => (
            <span key={i} className="gv-pill" style={{ whiteSpace: 'pre-wrap' }}>
              <Paperclip size={11} style={{ flex: 'none' }} /> {name}{isCut && ' (only its beginning)'}
            </span>
          ))}
        </div>
      )}
      {files.map(({ name, missing }, i) => missing !== undefined && (
        <div key={i} className="gv-muted" style={{ fontSize: 'var(--text-xs)' }}>Not attached: {name} ({missing})</div>
      ))}
    </div>
  );
}

/** What a program that is connected has written can lack its ID. */
const keyOfAttachment = ({ id }: AttachmentRecord, at: number): string => (typeof id === 'string' && id ? id : `att_${at}`);

export interface MessageRowProps {
  readonly message: MessageRecord;
  readonly index: number;
  readonly totalCount: number;
  /** It stands in the chat of the assistant. */
  readonly isAssistants?: boolean | undefined;
  /** The day, above the first message of it there. */
  readonly day?: string | undefined;
  readonly displayContent: string;
  readonly thinkingText?: string | undefined;
  readonly isThinkingExpanded: boolean;
  readonly expandedTools: Readonly<Record<string, boolean>>;
  readonly isSearchHit: boolean;
  /** What it is being changed to. */
  readonly editingText: string | undefined;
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
  readonly trailingCard?: ReactNode | undefined;
  readonly onRegisterRef: (messageId: string, el: HTMLElement | null) => void;
  readonly onToggleThinking: (messageId: string) => void;
  readonly onToggleTool: (callId: string) => void;
  readonly onStartEdit: (msg: MessageRecord) => void;
  readonly onChangeEditingText: (msg: MessageRecord, text: string) => void;
  readonly onSaveEdit: (msgIndex: number, newText: string) => void;
  readonly onCancelEdit: (messageId: string) => void;
  readonly onRegenerate: (assistantIndex: number) => void;
  readonly onForkAt: ((msg: MessageRecord) => void) | undefined;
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
    isAssistants,
    day,
    displayContent: content,
    thinkingText,
    isThinkingExpanded,
    expandedTools,
    isSearchHit,
    editingText,
    isTurnActive,
    ownTurn,
    isGoingOn,
    branchActionBusy,
    showMemoryProvenance,
    turnInjection,
    notes,
    client,
    trailingCard,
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
  const [openDocument, setOpenDocument] = usePlaceState<{
    readonly key: string;
    readonly kind: DocumentArtifactKind;
    readonly name: string;
  } | null>(`message.document ${m.id}`, null);
  const documentShown = openDocument && m.attachments?.find((att, at) => att && keyOfAttachment(att, at) === openDocument.key);
  const { text: displayContent, files: namedFiles, outputs } = useMemo(
    () => (m.role === 'user' ? sentParts(content) : { text: content, files: [], outputs: [] }),
    [m.role, content],
  );
  const fileNames = useMemo(() => new Set(namedFiles.map(({ name }) => name)), [namedFiles]);
  const store = useActiveClientStore();
  const isStreaming = m.deliveryState === 'streaming';
  const pill = isStreaming ? 'running' : endWord(m);
  /** The outside program that wrote it. */
  const program = !m.driverId || m.driverId === 'native' ? undefined : m.driverId === 'acp' ? 'ACP agent' : PROGRAM_NAMES[m.driverId];
  const items = useMemo(() => (
    m.role === 'user' ? [] : withoutRepeats(inOrder({ ...m, tools: m.tools?.map((call) => callIn(m, call)) }, content))
  ), [m, content]);
  const lastInBrowser = useMemo(() => items.findLast((item) => item.kind === 'call' && usesBrowser(item.tool.toolName)), [items]);
  const words = (): string => (m.role === 'user' ? displayContent : wordsOf(m, content));

  const actionButtons = (
    <div className="gv-msg-actions">
      <button
        type="button"
        className="gv-icon-btn"
        title="Copy message"
        onClick={() => {
          void safeCopyText(words()).then((ok) => {
            onNotify(
              ok ? 'Copied' : "The browser doesn't let this page copy. Select the text and copy it yourself.",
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
          onClick={() => onStartEdit(m)}
        >
          <Pencil size={13} />
        </button>
      )}
      {m.role === 'assistant' && !isTurnActive && !m.unasked && ownTurn?.isAsked !== false && (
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
      {onForkAt && (
        <button
          type="button"
          className="gv-icon-btn"
          title="New chat from here"
          disabled={branchActionBusy}
          onClick={() => onForkAt(m)}
        >
          <GitBranch size={13} />
        </button>
      )}
      <button
        type="button"
        className="gv-icon-btn"
        title="Go back to this message"
        onClick={() => onRequestRewind(m)}
      >
        <RotateCcw size={13} />
      </button>
      {m.role === 'assistant' && items.some(({ kind }) => kind === 'text') && (
        <button
          type="button"
          className="gv-icon-btn"
          title="Read aloud"
          aria-label="Read aloud"
          onClick={() => onSpeak(words())}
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
              <span>{thinkingLine(m)}</span>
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
              const key = keyOfAttachment(att, attIdx);
              if (attachedPictureType(att)) {
                return <AttachedPicture key={key} client={client} sessionId={m.sessionId} messageId={m.id} attachment={att} maxHeight={140} />;
              }
              const docKind = detectDocumentKind(mime, name);
              // The service draws the pages of a PDF, so its contents need not be here.
              if (docKind && (att.dataBase64 || att.storedAs || (docKind === 'pdf' && att.dataLeftOut))) {
                const isOpen = openDocument?.key === key;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`gv-pill gv-attach-chip ${isOpen ? 'gv-pill-ok' : ''}`}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setOpenDocument(isOpen ? null : { key, kind: docKind, name })}
                  >
                    <Paperclip size={11} /> {docKind.toUpperCase()} · {name} ({isOpen ? 'Hide' : 'Preview'})
                  </button>
                );
              }
              if (docKind) {
                return <span key={key} className="gv-pill gv-attach-chip gv-pill-ok"><Paperclip size={11} /> {docKind.toUpperCase()} · {name}</span>;
              }
              return <span key={key} className="gv-pill gv-attach-chip"><Paperclip size={11} /> {name}</span>;
            })}
          </div>
          {openDocument && documentShown && (
            <Suspense fallback={<div className="gv-card gv-muted">Loading {openDocument.kind.toUpperCase()} preview…</div>}>
              <DocumentArtifactViewer
                id={`${m.id} ${openDocument.key}`}
                kind={openDocument.kind}
                title={openDocument.name}
                dataBase64OrUri={documentShown.dataBase64}
                stored={storedFileOf(client, m.sessionId, m.id, documentShown)}
                pdf={pdfOfMessage(client, m.sessionId, m.id, documentShown)}
              />
            </Suspense>
          )}
        </div>
      )}

      {items.map((item) => {
        if (item.kind === 'call') {
          const card = {
            tool: item.tool, isCutOff: m.isCutOff, expanded: Boolean(expandedTools[item.key]), onToggle: onToggleTool, client, sessionId: m.sessionId, turnId: m.turnId, onNotify,
          };
          return (
            <Fragment key={item.key}>
              {store && (item.tool.status === 'running' || item.tool.page || agentNameIn(item.tool.label) !== undefined)
                ? <LiveCallCard {...card} store={store} />
                : <ToolCallCard {...card} />}
              {item === lastInBrowser && <ShowBrowser message={m} />}
            </Fragment>
          );
        }
        const isWritten = isStreaming && item === items.at(-1);
        return (
          <div key={item.key} className="gv-markdown">
            <MarkdownMessage content={item.text} streaming={isWritten} />
            {isWritten && <span className="gv-streaming-cursor" />}
          </div>
        );
      })}

      {editingText !== undefined ? (
        // The bubble is as wide as what is in it, and that is not to be the text while it is typed
        <div className="gv-dest-stack" style={{ marginTop: 6, width: 620, maxWidth: '100%' }}>
          <textarea
            data-kept
            className="gv-input"
            aria-label="Your message"
            rows={linesIn(editingText, 3, 12)}
            value={editingText}
            readOnly={branchActionBusy}
            onChange={(e) => onChangeEditingText(m, e.target.value)}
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
            <button type="button" className="gv-btn" disabled={branchActionBusy} onClick={() => onCancelEdit(m.id)}>
              Cancel
            </button>
          </div>
        </div>
      ) : m.role === 'user' ? (
        <div className="gv-markdown">
          <MarkdownMessage content={displayContent} names={fileNames} />
          <NamedFiles files={namedFiles} />
          {outputs.map((output, i) => <CommandOutput key={i} name={`${m.id} ${i}`} of={output} />)}
        </div>
      ) : isStreaming && items.at(-1)?.kind !== 'text' ? (
        <div className="gv-markdown"><span className="gv-streaming-cursor" /></div>
      ) : null}

      {m.role === 'assistant' && m.deliveryState === 'sent' && (
        <MemoryProvenanceChip
          client={client}
          enabled={showMemoryProvenance}
          content={m.content}
          turnInjection={turnInjection}
          tools={m.tools}
        />
      )}
    </>
  );

  return (
    <div
      className={`gv-message-wrap ${m.role === 'user' ? 'user-wrap' : ''} ${ownTurn?.isFolded ? 'gv-folded' : ''}`}
      data-message-index={idx}
    >
      <DayLine day={day} />
      <article
        ref={(el) => onRegisterRef(m.id, el)}
        aria-posinset={idx + 1}
        aria-setsize={totalCount}
        className={`gv-message ${m.role} ${isSearchHit ? 'search-match' : ''}`}
      >
        {m.role === 'assistant' ? (
          <>
            <div className="gv-msg-gutter" aria-hidden="true">
              {!ownTurn?.isFolded && (isAssistants ? <ChatFace /> : <Spark size={16} />)}
            </div>
            <div className="gv-msg-body">
              {m.unasked && <AboutLine about={m.unasked} at={m.createdAt} />}
              {bodyNodes}
              {!isGoingOn && <div className="gv-message-meta">
                <span className="gv-row-wrap">
                  {program}
                  {isStreaming && store ? <LiveWord store={store} sessionId={m.sessionId} /> : pill && <span className="gv-pill">{pill}</span>}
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
      {trailingCard}
    </div>
  );
});
