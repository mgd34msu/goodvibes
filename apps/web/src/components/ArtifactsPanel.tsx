import { memo, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Download, ExternalLink, FileCode2, FolderOpen, Square, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { fileSizeText, fileText, type AttachmentRecord, type MessageRecord } from '@goodvibes/contracts';
import { codeBlocks } from '@goodvibes/contracts/code-fence';
import { safeCopyText } from '../lib/copy-text.ts';
import { openWorkspaceFile, revealInFileManager } from '../lib/desktop-actions.ts';
import { useIsOnThisComputer } from '../lib/desktop-hosts.ts';
import { detectDocumentKind, getDocumentMimeType, type DocumentArtifactKind } from '../lib/document-kind.ts';
import { decodeBase64Bytes, safeAtob } from '../lib/file-bytes.ts';
import { lazy, loadPart } from '../lib/lazy-part.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { saveFile } from '../lib/save-file.ts';
import { pdfOfMessage, storedFileOf } from '../lib/pdf-viewer-state.ts';
import { HighlightedCodeBlock } from '../lib/syntax.tsx';
import { AttachedPicture, attachedPictureType } from './AttachedPicture.tsx';
import { ShortcutHint } from './ShortcutHint.tsx';
import { isSafeAttachmentImageMime } from './MarkdownMessage.tsx';

const DocumentArtifactViewer = lazy(() =>
  import('./DocumentArtifactViewer.tsx').then((m) => ({ default: m.DocumentArtifactViewer })),
);

export interface SessionArtifact {
  readonly id: string;
  readonly title: string;
  readonly language: string;
  readonly content: string;
  readonly messageId: string;
  readonly isAttachment?: boolean | undefined;
  readonly source?: { readonly sessionId: string; readonly attachment: AttachmentRecord } | undefined;
  readonly filePath?: string | undefined;
}

function extractSafeWorkspaceHintPath(hint: string): string | undefined {
  const trimmed = hint.trim();
  if (!trimmed || /\s/.test(trimmed) || !trimmed.includes('.') || trimmed.includes('://')) {
    return undefined;
  }
  return trimmed;
}

/**
 * What is in each message, as long as it is on the page. While a reply is written only its message is another one with each
 * piece of it, so only that is looked through again.
 */
const foundIn = new WeakMap<MessageRecord, readonly SessionArtifact[]>();

/** The attached files and the pieces of code of a message. A piece of code without a name has no title here. */
function artifactsOf(msg: MessageRecord): readonly SessionArtifact[] {
  const known = foundIn.get(msg);
  if (known) return known;
  const out: SessionArtifact[] = [];
  for (const att of Array.isArray(msg.attachments) ? msg.attachments : []) {
    if (!att || typeof att !== 'object') continue;
    const mime = typeof att.mimeType === 'string' ? att.mimeType.trim() : '';
    const name = typeof att.name === 'string' && att.name.trim() ? att.name : 'attachment';
    const docKind = detectDocumentKind(mime, name);
    const attPath = typeof att.path === 'string' && att.path.trim() ? att.path.trim() : undefined;
    out.push({
      id: `${msg.id}_att_${att.id}`,
      title: `Attachment: ${name}`,
      language: docKind ?? (attachedPictureType(att) || isSafeAttachmentImageMime(mime) ? 'image' : 'text'),
      content: typeof att.dataBase64 === 'string' && att.dataBase64 ? `data:${mime || (docKind ? getDocumentMimeType(docKind) : 'application/octet-stream')};base64,${att.dataBase64}` : (att.path ?? name),
      messageId: msg.id,
      isAttachment: true,
      source: { sessionId: msg.sessionId, attachment: att },
      ...(attPath ? { filePath: attPath } : {}),
    });
  }
  let idx = 0;
  for (const { lang, note, code, isWhole } of msg.role === 'assistant' && typeof msg.content === 'string' ? codeBlocks(msg.content) : []) {
    if (!isWhole || code.trim().length < 8) continue;
    idx += 1;
    const hintPath = extractSafeWorkspaceHintPath(note);
    out.push({
      id: `${msg.id}_art_${idx}`,
      title: note,
      language: lang || 'text',
      content: code,
      messageId: msg.id,
      isAttachment: false,
      ...(hintPath ? { filePath: hintPath } : {}),
    });
  }
  foundIn.set(msg, out);
  return out;
}

/** The attached files and the pieces of code of a chat, in the order they came. */
export function extractSessionArtifacts(messages: readonly MessageRecord[]): SessionArtifact[] {
  const out: SessionArtifact[] = [];
  for (const msg of messages) {
    for (const art of artifactsOf(msg)) out.push(art.title ? art : { ...art, title: `${art.language.toUpperCase()}, piece ${out.length + 1}` });
  }
  return out;
}

const ArtifactRow = memo(function ArtifactRow({ id, title, language, isShown, onShow }: Pick<SessionArtifact, 'id' | 'title' | 'language'> & {
  readonly isShown: boolean;
  readonly onShow: (id: string) => void;
}) {
  return (
    <button type="button" className={`gv-nav-item ${isShown ? 'active' : ''}`} aria-current={isShown ? 'true' : undefined} data-row={id} onClick={() => onShow(id)}>
      <span className="gv-truncate">{title}</span>
      <span className="gv-pill">{language}</span>
    </button>
  );
});

/** What an attached file says that has no viewer of its own. */
function textOfAttachment(artifact: SessionArtifact): string | undefined {
  if (!artifact.isAttachment || artifact.language !== 'text' || !artifact.content.startsWith('data:')) return undefined;
  const bytes = decodeBase64Bytes(artifact.content);
  return (bytes && fileText(bytes)) ?? 'This file holds no text that can be shown.';
}

/** So much of a text that is too large for the page is shown. */
function BeginningOfText({ client, messageId, sessionId, attachment }: {
  readonly client: GoodVibesClient;
  readonly messageId: string;
  readonly sessionId: string;
  readonly attachment: AttachmentRecord;
}) {
  const [shown, setShown] = useState<{ readonly text: string; readonly note?: string | undefined }>({ text: 'Loading…' });
  useEffect(() => {
    const leaving = new AbortController();
    client.call<{ readonly dataBase64: string; readonly nextOffset?: number }>('session.file', { sessionId, messageId, fileId: attachment.id }, { isRepeatable: true, signal: leaving.signal })
      .then(({ dataBase64, nextOffset }) => {
        const bytes = decodeBase64Bytes(dataBase64) ?? new Uint8Array(0);
        // Not in the middle of a line, nor of a letter.
        const whole = nextOffset === undefined ? bytes : bytes.subarray(0, bytes.lastIndexOf(10) + 1 || bytes.length);
        const text = fileText(whole);
        setShown(text === undefined
          ? { text: 'This file holds no text that can be shown.' }
          : { text, note: nextOffset === undefined ? undefined : `The first ${fileSizeText(whole.length)} of ${fileSizeText(attachment.sizeBytes)}. Download the file to see the rest.` });
      })
      .catch((err: unknown) => { if (!leaving.signal.aborted) setShown({ text: errMsg(err) }); });
    return () => leaving.abort();
  }, [client, sessionId, messageId, attachment.id]);
  return (
    <>
      {shown.note && <div className="gv-muted">{shown.note}</div>}
      <pre className="gv-attached-text">{shown.text}</pre>
    </>
  );
}

export function ArtifactsPanel(props: {
  readonly open: boolean;
  readonly client?: GoodVibesClient | null | undefined;
  readonly messages: readonly MessageRecord[];
  /** Earlier messages, and what they hold, are still on their way. */
  readonly isLoading?: boolean | undefined;
  /** Loads the earlier messages that did not come. */
  readonly onLoadRest?: (() => void) | undefined;
  readonly activeCwd?: string | undefined;
  readonly onClose: () => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { open, client, messages, isLoading, onLoadRest, activeCwd, onClose, onNotify } = props;
  const isOnThisComputer = useIsOnThisComputer();
  const artifacts = useMemo(() => extractSessionArtifacts(messages), [messages]);
  const [selectedId, setSelectedId] = usePlaceState<string | null>('chat.files.shown', null);
  const [download, setDownload] = useState<{ readonly id: string; readonly percent: number; readonly stop: () => void } | null>(null);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });

  const active = artifacts.find((a) => a.id === selectedId) ?? artifacts[artifacts.length - 1];
  const attachedText = useMemo(() => (open && active ? textOfAttachment(active) : undefined), [open, active]);

  if (!open) return null;

  const downloadArtifact = (art: SessionArtifact): void => {
    const dataUriMatch = art.isAttachment ? /^data:([^;,]+);base64,([\s\S]+)$/i.exec(art.content) : null;
    let blob: Blob;
    let ext = art.language === 'typescript' || art.language === 'ts' ? 'ts'
      : art.language === 'javascript' || art.language === 'js' ? 'js'
      : art.language === 'python' || art.language === 'py' ? 'py'
      : art.language === 'rust' || art.language === 'rs' ? 'rs'
      : art.language === 'svg' ? 'svg'
      : art.language === 'json' ? 'json'
      : art.language === 'markdown' || art.language === 'md' ? 'md'
      : art.language === 'pdf' || art.language === 'docx' || art.language === 'xlsx' || art.language === 'pptx' ? art.language
      : 'txt';
    if (dataUriMatch) {
      const rawMime = (dataUriMatch[1] ?? 'application/octet-stream').trim().toLowerCase();
      const docKindForMime = detectDocumentKind(rawMime, art.title);
      const safeMime = docKindForMime
        ? getDocumentMimeType(docKindForMime)
        : isSafeAttachmentImageMime(rawMime)
          ? rawMime
          : 'application/octet-stream';
      const b64 = (dataUriMatch[2] ?? '').replace(/\s+/g, '');
      const raw = safeAtob(b64);
      if (raw === null) {
        onNotify('This file was not stored whole, so it cannot be downloaded.', 'error');
        return;
      }
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      blob = new Blob([bytes], { type: safeMime });
      if (docKindForMime) ext = docKindForMime;
      else if (safeMime === 'image/png') ext = 'png';
      else if (safeMime === 'image/jpeg') ext = 'jpg';
      else if (safeMime === 'image/webp') ext = 'webp';
      else if (safeMime === 'image/gif') ext = 'gif';
    } else {
      blob = new Blob([art.content], { type: 'text/plain;charset=utf-8' });
    }
    // A file keeps its name, and one that lacks the ending of its kind gets it. Only the title of a piece of code is shortened.
    const title = art.title.replace(/^Attachment:\s*/i, '');
    const wanted = dataUriMatch ? title : title.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^[.-]+/, '').slice(0, 48) || 'artifact';
    const ending = /\.(\w+)$/.exec(wanted)?.[1]?.toLowerCase().replace('jpeg', 'jpg');
    const name = ending === ext || (dataUriMatch && ext === 'txt') ? wanted : `${wanted}.${ext}`;
    void saveFile(name, blob, onNotify, `Downloaded ${name}`);
  };

  /** A file that does not stand in its message comes in pieces. */
  const downloadStored = async (art: SessionArtifact, { sessionId, attachment }: NonNullable<SessionArtifact['source']>): Promise<void> => {
    if (!client) return;
    const stopper = new AbortController();
    const show = (bytes: number): void => {
      setDownload({ id: art.id, percent: Math.floor((bytes / attachment.sizeBytes) * 100), stop: () => stopper.abort() });
    };
    show(0);
    try {
      const { getLargeFile } = await loadPart(() => import('../lib/large-attachments.ts'));
      const content = await getLargeFile(client, { sessionId, messageId: art.messageId, fileId: attachment.id }, { onBytes: show, signal: stopper.signal });
      await saveFile(attachment.name, content, onNotify, `Downloaded ${attachment.name}`);
    } catch (err) {
      if (!stopper.signal.aborted) throw err;
    } finally {
      setDownload(null);
    }
  };

  /** The contents of a large file can still be on their way. */
  const downloadWhole = async (art: SessionArtifact): Promise<void> => {
    const message = art.source?.attachment.dataLeftOut ? messages.find(({ id }) => id === art.messageId) : undefined;
    try {
      if (art.source?.attachment.storedAs !== undefined) {
        await downloadStored(art, art.source);
        return;
      }
      const whole = client && message ? extractSessionArtifacts([await client.wholeMessage(message)]).find(({ id }) => id === art.id) : art;
      if (whole) downloadArtifact(whole);
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  const svgDataUri = active && active.language === 'svg' && active.content.trim().startsWith('<svg')
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(active.content)}`
    : null;
  const stored = active?.source?.attachment.storedAs !== undefined ? active.source : undefined;
  const picture = active?.language === 'image' && (stored || active.source?.attachment.dataBase64) ? active.source : undefined;
  const activeDocKind: DocumentArtifactKind | null =
    active && (active.language === 'pdf' || active.language === 'docx' || active.language === 'xlsx' || active.language === 'pptx')
      ? active.language
      : null;
  // The service draws the pages of a PDF, so its contents need not be here.
  const canShowDocument = active !== undefined && (/^data:[^;,]+;base64,/i.test(active.content) || stored !== undefined
    || (activeDocKind === 'pdf' && active.source?.attachment.dataLeftOut === true));

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal gv-artifacts-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Files of this chat"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between">
          <div className="gv-row">
            <FileCode2 size={16} />
            <strong>Files of this chat ({artifacts.length})</strong>
            {isLoading && <span className="gv-muted">Looking through earlier messages…</span>}
            {onLoadRest && (
              <>
                <span className="gv-muted">Earlier messages were not looked through.</span>
                <button type="button" className="gv-btn" onClick={onLoadRest}>Try again</button>
              </>
            )}
          </div>
          <div className="gv-row">
            <ShortcutHint>Esc</ShortcutHint>
            <button type="button" className="gv-icon-btn" aria-label="Close the files of this chat" onClick={onClose}><X size={16} /></button>
          </div>
        </div>

        {artifacts.length === 0 ? !isLoading && !onLoadRest && (
          <div className="gv-muted" style={{ padding: '24px 8px' }}>
            Nothing here yet. The files you attach and the pieces of code in the answers are listed here.
          </div>
        ) : (
          <div className="gv-artifacts-layout">
            <div className="gv-artifacts-list">
              {artifacts.map(({ id, title, language }) => (
                <ArtifactRow key={id} id={id} title={title} language={language} isShown={active?.id === id} onShow={setSelectedId} />
              ))}
            </div>
            {active && (
              <div className="gv-artifacts-detail">
                <div className="gv-artifacts-detail-head">
                  <strong className="gv-artifacts-detail-title" title={active.title}>{active.title}</strong>
                  <div className="gv-artifacts-detail-actions">
                    {isOnThisComputer && activeCwd && active.filePath && (
                      <>
                        <button
                          type="button"
                          className="gv-btn"
                          title="Show in Folder"
                          onClick={() => {
                            void revealInFileManager(active.filePath!, activeCwd).then((ok) => {
                              if (!ok) onNotify(`${active.filePath} could not be shown. It may not be in the folder of this chat.`, 'error');
                            });
                          }}
                        >
                          <FolderOpen size={12} /> Show in Folder
                        </button>
                        <button
                          type="button"
                          className="gv-btn"
                          title="Open File"
                          onClick={() => {
                            void openWorkspaceFile(active.filePath!, activeCwd).then((ok) => {
                              if (!ok) onNotify(`${active.filePath} could not be opened. It may not be in the folder of this chat.`, 'error');
                            });
                          }}
                        >
                          <ExternalLink size={12} /> Open File
                        </button>
                      </>
                    )}
                    {!stored && (
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={() => {
                          void safeCopyText(attachedText ?? active.content).then((ok) => {
                            onNotify(
                              ok ? 'Copied.' : "This browser didn't copy it. Select it and copy it by hand.",
                              ok ? 'info' : 'error',
                            );
                          });
                        }}
                      >
                        <Copy size={12} /> Copy
                      </button>
                    )}
                    {download?.id === active.id ? (
                      <button type="button" className="gv-btn gv-btn-danger" onClick={download.stop}>
                        <Square size={12} /> Stop ({download.percent}%)
                      </button>
                    ) : (
                      <button type="button" className="gv-btn gv-btn-accent" disabled={download !== null} onClick={() => void downloadWhole(active)}>
                        <Download size={12} /> Download
                      </button>
                    )}
                  </div>
                </div>
                {svgDataUri && (
                  <div className="gv-card" style={{ alignItems: 'center', background: '#fff', padding: 12 }}>
                    <img src={svgDataUri} alt={active.title} style={{ maxHeight: 220, maxWidth: '100%' }} />
                  </div>
                )}
                <div className="gv-artifacts-preview">
                  {picture ? (
                    <div className="gv-card" style={{ alignItems: 'center', justifyContent: 'center', padding: 16 }}>
                      <AttachedPicture key={active.id} client={client} messageId={active.messageId} {...picture} maxHeight="60vh" />
                    </div>
                  ) : canShowDocument && activeDocKind ? (
                    <Suspense fallback={<div className="gv-card gv-muted">Loading {activeDocKind.toUpperCase()} viewer…</div>}>
                      <DocumentArtifactViewer
                        id={`files ${active.id}`}
                        kind={activeDocKind}
                        title={active.title.replace(/^Attachment:\s*/i, '')}
                        dataBase64OrUri={stored ? undefined : active.content}
                        stored={stored && storedFileOf(client, stored.sessionId, active.messageId, stored.attachment)}
                        pdf={active.source && pdfOfMessage(client, active.source.sessionId, active.messageId, active.source.attachment)}
                        onDownload={() => void downloadWhole(active)}
                      />
                    </Suspense>
                  ) : stored && client ? (
                    <BeginningOfText key={active.id} client={client} messageId={active.messageId} {...stored} />
                  ) : attachedText !== undefined ? (
                    <pre className="gv-attached-text">{attachedText}</pre>
                  ) : (
                    <HighlightedCodeBlock code={active.content} language={active.language} />
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}
