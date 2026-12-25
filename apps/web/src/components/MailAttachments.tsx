import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Eye, Paperclip, X } from 'lucide-react';
import { readMailFile, type GoodVibesClient } from '@goodvibes/client-runtime';
import { fileSizeText, fileText, pictureType } from '@goodvibes/contracts';
import { detectDocumentKind } from '../lib/document-parsers.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';

const DocumentArtifactViewer = lazy(() =>
  import('./DocumentArtifactViewer.tsx').then((m) => ({ default: m.DocumentArtifactViewer })),
);

export interface MailAttachment {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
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

function OpenedFile({ client, file, onClose }: { readonly client: GoodVibesClient; readonly file: MailAttachment; readonly onClose: () => void }) {
  const [bytes, setBytes] = useState<FileBytes>();
  const [error, setError] = useState<string>();
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, onEscape: onClose });
  useEffect(() => {
    let closed = false;
    readMailFile(client, file.id).then(
      (read) => { if (!closed) setBytes(read); },
      (err) => { if (!closed) setError(errMsg(err)); },
    );
    return () => { closed = true; };
  }, [client, file.id]);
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
            <button type="button" className="gv-btn gv-btn-accent" disabled={!bytes} onClick={() => bytes && download(file.filename, bytes)}>
              <Download size={12} /> Download
            </button>
            <button type="button" className="gv-icon-btn" aria-label="Close file" onClick={onClose}><X size={16} /></button>
          </div>
        </div>
        <div className="gv-artifacts-preview">
          {error !== undefined ? <div className="gv-banner-warn" role="alert">{error}</div>
            : bytes ? <FileContent file={file} bytes={bytes} />
            : <div className="gv-muted">Fetching the file…</div>}
        </div>
      </div>
    </div>,
    portalTarget,
  );
}

/** What a mail has attached. The files come from the mail account when they are opened or downloaded. */
export function MailAttachments({ client, attachments, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly attachments?: readonly MailAttachment[] | undefined;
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
          <li key={a.id} className="gv-row-between">
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <Paperclip size={12} aria-hidden /> {a.filename} <span className="gv-muted">({fileSizeText(a.sizeBytes)})</span>
            </span>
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
          </li>
        ))}
      </ul>
      {opened && <OpenedFile client={client} file={opened} onClose={() => setOpened(undefined)} />}
    </>
  );
}
