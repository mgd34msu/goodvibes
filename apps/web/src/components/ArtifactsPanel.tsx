import { memo, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Download, ExternalLink, FileCode2, FolderOpen, Square, X } from 'lucide-react';
import { whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import { fileSizeText, fileText, type AttachmentRecord, type MessageRecord } from '@goodvibes/contracts';
import { codeBlocks } from '@goodvibes/contracts/code-fence';
import { codeFileName, codeTitle } from '../lib/code-file-names.ts';
import { canCopyPictures, copyPicture, copyTextOnceRead, textOfPdf } from '../lib/copy-file-contents.ts';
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

interface ListedFile {
  readonly id: string;
  readonly title: string;
  readonly language: string;
  readonly messageId: string;
  readonly filePath?: string | undefined;
}
interface PieceOfCode extends ListedFile {
  readonly code: string;
  readonly source?: undefined;
}
interface AttachedFile extends ListedFile {
  readonly code?: undefined;
  readonly source: { readonly sessionId: string; readonly attachment: AttachmentRecord };
}
export type SessionArtifact = PieceOfCode | AttachedFile;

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
      messageId: msg.id,
      source: { sessionId: msg.sessionId, attachment: att },
      ...(attPath ? { filePath: attPath } : {}),
    });
  }
  let idx = 0;
  for (const { lang, note, code, isWhole } of msg.role === 'assistant' && typeof msg.content === 'string' ? codeBlocks(msg.content) : []) {
    if (!isWhole || code.trim().length < 8) continue;
    idx += 1;
    const title = codeTitle(note);
    const hintPath = extractSafeWorkspaceHintPath(title);
    out.push({
      id: `${msg.id}_art_${idx}`,
      title,
      language: lang || 'text',
      code,
      messageId: msg.id,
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

const nameOf = ({ title }: SessionArtifact): string => title.replace(/^Attachment:\s*/i, '');

const NO_TEXT = 'This file holds no text that can be shown.';

/** What an attached file says that has no viewer of its own. Nothing when it is no text. */
function textOfAttachment({ language, source }: SessionArtifact): string | undefined {
  if (language !== 'text' || !source?.attachment.dataBase64) return undefined;
  const bytes = decodeBase64Bytes(source.attachment.dataBase64);
  return bytes ? fileText(bytes) : undefined;
}

/** In the place of a file whose contents are still on their way. Once they are here, its message has them. */
function LateContents({ client, message, name }: { readonly client: GoodVibesClient; readonly message: MessageRecord; readonly name: string }) {
  const [problem, setProblem] = useState<string | null>(null);
  const load = (): void => {
    setProblem(null);
    client.wholeMessage(message).catch((err: unknown) => setProblem(whyNotDone(`${name} can't be shown here`, err)));
  };
  useEffect(load, [client, message.id]);
  if (problem === null) return <div className="gv-muted">Loading…</div>;
  return (
    <div className="gv-row-wrap" role="alert">
      <span>{problem}</span>
      <button type="button" className="gv-btn" onClick={load}>Try again</button>
    </div>
  );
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
          ? { text: NO_TEXT }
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
  const [copying, setCopying] = useState<string | null>(null);
  const preview = useRef<HTMLDivElement | null>(null);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });

  const active = artifacts.find((a) => a.id === selectedId) ?? artifacts[artifacts.length - 1];
  const attachedText = useMemo(() => (open && active ? textOfAttachment(active) : undefined), [open, active]);

  if (!open) return null;

  const downloadArtifact = (art: SessionArtifact): void => {
    if (!art.source) {
      const name = codeFileName(art);
      void saveFile(name, new Blob([art.code], { type: 'text/plain;charset=utf-8' }), onNotify, `Downloaded ${name}`);
      return;
    }
    const { mimeType, dataBase64 } = art.source.attachment;
    const raw = dataBase64 === undefined ? null : safeAtob(dataBase64);
    if (raw === null) {
      onNotify('This file was not stored whole, so it cannot be downloaded.', 'error');
      return;
    }
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    const title = nameOf(art);
    const mime = mimeType.trim().toLowerCase();
    const docKind = detectDocumentKind(mime, title);
    const type = docKind ? getDocumentMimeType(docKind) : isSafeAttachmentImageMime(mime) ? mime : 'application/octet-stream';
    // A file keeps its name, and one that lacks the ending of its kind gets it.
    const own = docKind ?? ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as Readonly<Record<string, string>>)[type];
    const ending = /\.(\w+)$/.exec(title)?.[1]?.toLowerCase().replace('jpeg', 'jpg');
    const name = own === undefined || ending === own ? title : `${title}.${own}`;
    void saveFile(name, new Blob([bytes], { type }), onNotify, `Downloaded ${name}`);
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

  const code = active?.code;
  const svgDataUri = active?.language === 'svg' && code?.trim().startsWith('<svg')
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(code)}`
    : null;
  const file = active?.source?.attachment;
  const contents = file?.dataBase64;
  const stored = file?.storedAs !== undefined ? active?.source : undefined;
  const isLate = file?.dataLeftOut === true && contents === undefined;
  const isGone = file !== undefined && contents === undefined && !stored && !isLate;
  const lateMessage = isLate ? messages.find(({ id }) => id === active?.messageId) : undefined;
  const picture = active?.language === 'image' && (stored || contents) ? active.source : undefined;
  const activeDocKind: DocumentArtifactKind | null =
    active && (active.language === 'pdf' || active.language === 'docx' || active.language === 'xlsx' || active.language === 'pptx')
      ? active.language
      : null;
  // The service draws the pages of a PDF, so its contents need not be here.
  const canShowDocument = activeDocKind !== null && (Boolean(contents) || stored !== undefined || (activeDocKind === 'pdf' && isLate));
  const pdf = activeDocKind === 'pdf' && active?.source ? pdfOfMessage(client, active.source.sessionId, active.messageId, active.source.attachment) : undefined;
  const storedDocument = activeDocKind !== null && stored && active ? storedFileOf(client, stored.sessionId, active.messageId, stored.attachment) : undefined;

  const textOfShownDocument = async (): Promise<string> => {
    if (pdf?.ask) return textOfPdf(pdf.ask.byPress());
    const bytes = storedDocument ? await storedDocument.load(new AbortController().signal, false) : decodeBase64Bytes(contents ?? '');
    if (!bytes || activeDocKind === null || activeDocKind === 'pdf') throw new Error('It was not stored whole.');
    const { textOfDocument } = await loadPart(() => import('../lib/document-parsers.ts'));
    return textOfDocument(activeDocKind, bytes);
  };
  const copyShownPicture = async (): Promise<boolean> => {
    const shown = preview.current?.querySelector('img');
    if (!shown?.complete || shown.naturalWidth === 0) throw new Error("It isn't shown here.");
    return copyPicture(shown);
  };
  /** What Copy does with the file that is shown. Nothing when it holds neither text nor a picture this browser copies. */
  const copyIt = code !== undefined ? () => safeCopyText(code)
    : picture ? (canCopyPictures() ? copyShownPicture : undefined)
    : canShowDocument ? (pdf && !pdf.ask ? undefined : () => copyTextOnceRead(textOfShownDocument()))
    : attachedText ? () => safeCopyText(attachedText)
    : undefined;
  const copy = async (art: SessionArtifact, take: () => Promise<boolean>): Promise<void> => {
    setCopying(art.id);
    try {
      const ok = await take();
      onNotify(ok ? 'Copied.' : `This browser didn't copy it.${picture ? '' : ' Select it and copy it by hand.'}`, ok ? 'info' : 'error');
    } catch (err) {
      onNotify(whyNotDone(`${nameOf(art)} can't be copied`, err), 'error');
    } finally {
      setCopying(null);
    }
  };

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
                    {(copyIt || isLate) && (
                      <button type="button" className="gv-btn" disabled={!copyIt || copying !== null} onClick={() => { if (copyIt) void copy(active, copyIt); }}>
                        <Copy size={12} /> {copying === active.id ? 'Copying…' : 'Copy'}
                      </button>
                    )}
                    {isGone ? null : download?.id === active.id ? (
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
                <div className="gv-artifacts-preview" ref={preview}>
                  {code !== undefined ? (
                    <HighlightedCodeBlock code={code} language={active.language} />
                  ) : contents === '' ? (
                    <div className="gv-muted">This file is empty.</div>
                  ) : isGone ? (
                    <div className="gv-muted">The file itself was not kept.{file?.path && ` It was at ${file.path}.`}</div>
                  ) : picture ? (
                    <div className="gv-card" style={{ alignItems: 'center', justifyContent: 'center', padding: 16 }}>
                      <AttachedPicture key={active.id} client={client} messageId={active.messageId} {...picture} maxHeight="60vh" />
                    </div>
                  ) : canShowDocument && activeDocKind ? (
                    <Suspense fallback={<div className="gv-card gv-muted">Loading {activeDocKind.toUpperCase()} viewer…</div>}>
                      <DocumentArtifactViewer
                        id={`files ${active.id}`}
                        kind={activeDocKind}
                        title={nameOf(active)}
                        dataBase64OrUri={stored ? undefined : contents}
                        stored={storedDocument}
                        pdf={pdf}
                        onDownload={() => void downloadWhole(active)}
                      />
                    </Suspense>
                  ) : stored && client ? (
                    <BeginningOfText key={active.id} client={client} messageId={active.messageId} {...stored} />
                  ) : isLate && client && lateMessage ? (
                    <LateContents key={active.id} client={client} message={lateMessage} name={nameOf(active)} />
                  ) : (
                    <pre className="gv-attached-text">{attachedText ?? NO_TEXT}</pre>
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
