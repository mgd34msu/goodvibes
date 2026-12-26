import { Fragment, lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Download, ExternalLink, Eye, Paperclip, X } from 'lucide-react';
import { readMailFile, type GoodVibesClient } from '@goodvibes/client-runtime';
import { fileSizeText, fileText, mailPieces, pictureType } from '@goodvibes/contracts';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { detectDocumentKind } from '../lib/document-parsers.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { pdfOfMail } from '../lib/shown-pdf.ts';

const DocumentArtifactViewer = lazy(() =>
  import('./DocumentArtifactViewer.tsx').then((m) => ({ default: m.DocumentArtifactViewer })),
);

export interface MailAttachment {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly textAt?: number | undefined;
  readonly link?: string | undefined;
}

type FileBytes = Uint8Array<ArrayBuffer>;
type Notify = (msg: string, tone?: 'info' | 'success' | 'error') => void;

/** So much of a long text is put on the page at once. */
const TEXT_PIECE_CHARS = 400_000;

function download(name: string, bytes: FileBytes): void {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function TextOfFile({ text }: { readonly text: string }) {
  const [shown, setShown] = useState(TEXT_PIECE_CHARS);
  return (
    <>
      <pre className="gv-attached-text">{text.slice(0, shown)}</pre>
      {shown < text.length && (
        <button type="button" className="gv-btn" onClick={() => setShown(shown + TEXT_PIECE_CHARS)}>Show More</button>
      )}
    </>
  );
}

function Picture({ name, type, bytes }: { readonly name: string; readonly type: string; readonly bytes: FileBytes }) {
  const [url, setUrl] = useState<string>();
  const [cannotShow, setCannotShow] = useState(false);
  useEffect(() => {
    const made = URL.createObjectURL(new Blob([bytes], { type }));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [bytes, type]);
  if (cannotShow) return <div className="gv-muted">This picture can't be shown here.</div>;
  return url ? <img src={url} alt={name} style={{ maxHeight: '60vh', maxWidth: '100%' }} onError={() => setCannotShow(true)} /> : null;
}

function FileContent({ file, bytes }: { readonly file: MailAttachment; readonly bytes: FileBytes }) {
  const kind = detectDocumentKind(file.contentType, file.filename);
  const picture = pictureType(bytes) ?? /^image\/[\w.+-]+/i.exec(file.contentType)?.[0];
  const text = useMemo(() => (kind || picture ? undefined : fileText(bytes, file.contentType)), [bytes, file.contentType, kind, picture]);
  if (kind) {
    return (
      <Suspense fallback={<div className="gv-muted">Loading…</div>}>
        <DocumentArtifactViewer kind={kind} title={file.filename} file={bytes} />
      </Suspense>
    );
  }
  if (picture) return <Picture name={file.filename} type={picture} bytes={bytes} />;
  return text === undefined ? <div className="gv-muted">This file holds no text that can be shown.</div> : <TextOfFile text={text} />;
}

function OpenedFile({ client, file, isDownloading, onDownload, onClose }: {
  readonly client: GoodVibesClient;
  readonly file: MailAttachment;
  readonly isDownloading: boolean;
  readonly onDownload: () => void;
  readonly onClose: () => void;
}) {
  const [bytes, setBytes] = useState<FileBytes>();
  const [error, setError] = useState<string>();
  // Its pages come one by one, and the whole file only for a download.
  const isPdf = detectDocumentKind(file.contentType, file.filename) === 'pdf';
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, onEscape: onClose });
  useEffect(() => {
    if (isPdf) return undefined;
    let closed = false;
    readMailFile(client, file.id).then(
      (read) => { if (!closed) setBytes(read); },
      (err) => { if (!closed) setError(errMsg(err)); },
    );
    return () => { closed = true; };
  }, [client, file.id, isPdf]);
  return renderInModalPortal(
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal gv-artifacts-modal"
        role="dialog"
        aria-modal="true"
        aria-label={file.filename}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-artifacts-detail-head">
          <strong className="gv-artifacts-detail-title" title={file.filename}>{file.filename}</strong>
          <div className="gv-artifacts-detail-actions">
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={isPdf ? isDownloading : !bytes}
              onClick={() => (bytes ? download(file.filename, bytes) : onDownload())}
            >
              <Download size={12} /> Download
            </button>
            <button type="button" className="gv-icon-btn" aria-label="Close file" onClick={onClose}><X size={16} /></button>
          </div>
        </div>
        <div className="gv-artifacts-preview">
          {isPdf ? (
            <Suspense fallback={<div className="gv-muted">Loading…</div>}>
              <DocumentArtifactViewer kind="pdf" title={file.filename} pdf={pdfOfMail(client, file)} />
            </Suspense>
          ) : error !== undefined ? <div className="gv-banner-warn" role="alert">{error}</div>
            : bytes ? <FileContent file={file} bytes={bytes} />
            : <div className="gv-muted">Fetching the file…</div>}
        </div>
      </div>
    </div>,
    portalTarget,
  );
}

/** The pictures of an open mail come one after the other: each is a connection to the mail server of its own. */
let picturesOnTheWay: Promise<unknown> = Promise.resolve();

/** A picture in a mail, fetched once it is scrolled to. Where that fails, its name and its buttons are still there. */
function PictureInMail({ client, file }: { readonly client: GoodVibesClient; readonly file: MailAttachment }) {
  const [bytes, setBytes] = useState<FileBytes>();
  const placeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    let closed = false;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      picturesOnTheWay = picturesOnTheWay.then(async () => {
        const read = closed ? undefined : await readMailFile(client, file.id);
        if (!closed) setBytes(read);
      }).catch(() => {});
    });
    if (placeRef.current) seen.observe(placeRef.current);
    return () => {
      closed = true;
      seen.disconnect();
    };
  }, [client, file.id]);
  const type = bytes && pictureType(bytes);
  return <div ref={placeRef}>{type && <Picture name={file.filename} type={type} bytes={bytes} />}</div>;
}

/** A file that is kept online: the mail only has a link to it. */
function LinkToFile({ file, link }: { readonly file: MailAttachment; readonly link: string }) {
  return (
    <a
      className="gv-btn"
      style={{ flexShrink: 0 }}
      href={link}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Open ${file.filename}`}
      title={link}
      onClick={(e) => {
        e.preventDefault();
        void openExternalUrl(link);
      }}
    >
      <ExternalLink size={12} />
    </a>
  );
}

/** The files of a mail. They come from the mail account when they are opened or downloaded, and pictures in an open mail with it. */
export function MailAttachments({ client, attachments, showPictures = false, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly attachments?: readonly MailAttachment[] | undefined;
  readonly showPictures?: boolean;
  readonly onNotify: Notify;
}) {
  const [opened, setOpened] = useState<MailAttachment>();
  const [downloading, setDownloading] = useState<ReadonlySet<string>>(new Set());
  if (!attachments?.length || !client) return null;

  const fetchAndDownload = async (file: MailAttachment): Promise<void> => {
    setDownloading((ids) => new Set(ids).add(file.id));
    try {
      download(file.filename, await readMailFile(client, file.id));
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setDownloading((ids) => new Set([...ids].filter((id) => id !== file.id)));
    }
  };

  return (
    <>
      <ul aria-label="Attachments" style={{ listStyle: 'none', margin: 0, padding: 0, fontSize: 12, display: 'grid', gap: 4 }}>
        {attachments.map((a) => (
          <li key={a.id}>
            {showPictures && /^image\//i.test(a.contentType) && <PictureInMail client={client} file={a} />}
            <div className="gv-row-between">
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <Paperclip size={12} aria-hidden /> {a.filename} <span className="gv-muted">({a.link ? 'kept online' : fileSizeText(a.sizeBytes)})</span>
              </span>
              {a.link ? <LinkToFile file={a} link={a.link} /> : (
                <span className="gv-row" style={{ flexShrink: 0 }}>
                  <button type="button" className="gv-btn" aria-label={`Open ${a.filename}`} title="Open" onClick={() => setOpened(a)}>
                    <Eye size={12} />
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    aria-label={`Download ${a.filename}`}
                    title="Download"
                    disabled={downloading.has(a.id)}
                    onClick={() => void fetchAndDownload(a)}
                  >
                    <Download size={12} />
                  </button>
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>
      {opened && (
        <OpenedFile
          client={client}
          file={opened}
          isDownloading={downloading.has(opened.id)}
          onDownload={() => void fetchAndDownload(opened)}
          onClose={() => setOpened(undefined)}
        />
      )}
    </>
  );
}

/** What an open mail says, with its files where they stand. */
export function MailContent({ client, body, attachments = [], onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly body: string;
  readonly attachments?: readonly MailAttachment[] | undefined;
  readonly onNotify: Notify;
}) {
  const pieces = mailPieces(body, attachments);
  const last = pieces.length - 1;
  const show = (files: readonly MailAttachment[]): ReactNode => (
    <MailAttachments client={client} attachments={files} showPictures onNotify={onNotify} />
  );
  return (
    <>
      {body.trim() ? (
        <div className="gv-code" style={{ maxHeight: '60vh', overflowY: 'auto', display: 'grid', gap: 8 }}>
          {pieces.map(({ text, files }, i) => (
            <Fragment key={i}>
              {text && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit', margin: 0 }}>{text}</pre>}
              {i < last && show(files)}
            </Fragment>
          ))}
        </div>
      ) : (
        <div className="gv-muted">This mail has no text.</div>
      )}
      {show(pieces[last]!.files)}
    </>
  );
}
