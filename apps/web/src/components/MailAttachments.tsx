import { Fragment, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Download, ExternalLink, Eye, Paperclip, X } from 'lucide-react';
import { readMailFile, type GoodVibesClient } from '@goodvibes/client-runtime';
import { fileSizeText, fileText, mailPieces } from '@goodvibes/contracts';
import { pictureTypeOf } from '@goodvibes/documents/picture-types';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { detectDocumentKind } from '../lib/document-parsers.ts';
import { lazy } from '../lib/lazy-part.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { saveFile } from '../lib/save-file.ts';
import { pdfOfMail } from '../lib/shown-pdf.ts';
import { isPasskeyMissing, isStepUpCancelledError, unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { PictureFromService, readPage, type ServicePicture } from './AttachedPicture.tsx';
import { isSafeAttachmentImageMime } from './MarkdownMessage.tsx';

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

const PICTURE_NAME = /\.(?:png|jpe?g|gif|webp|hei[cf]|avif|tiff?|bmp)$/i;

/** Some mail programs send every file without its kind. */
const isWithoutKind = ({ contentType }: MailAttachment): boolean => /^(?:application\/octet-stream|binary\/octet-stream)?(?:;|$)/i.test(contentType.trim());

const isPicture = (file: MailAttachment): boolean =>
  /^image\//i.test(file.contentType) || (isWithoutKind(file) && PICTURE_NAME.test(file.filename));

/** A kind no browser shows, or only some: it stays with the service, which makes a PNG or JPEG of it. */
const isForService = (file: MailAttachment): boolean =>
  /^image\/(?:hei[cf]|(?:x-)?tiff?)\b/i.test(file.contentType) || (isWithoutKind(file) && /\.(?:hei[cf]|tiff?)$/i.test(file.filename));

const fromService = (file: MailAttachment): ServicePicture => ({
  name: file.filename,
  file,
  read: (client, page) => client.call('email.attachments.picture', { attachmentId: file.id, page }),
});

function Picture({ client, file, bytes }: { readonly client: GoodVibesClient; readonly file: MailAttachment; readonly bytes: FileBytes }) {
  const [url, setUrl] = useState<string>();
  const [isRefused, setIsRefused] = useState(false);
  const [picture] = useState(() => fromService(file));
  const known = pictureTypeOf(bytes);
  const type = known ?? /^image\/[\w.+-]+/i.exec(file.contentType)?.[0];
  const isForBrowser = !isRefused && (known === undefined || isSafeAttachmentImageMime(known));
  useEffect(() => {
    if (!isForBrowser) return undefined;
    const made = URL.createObjectURL(new Blob([bytes], type ? { type } : {}));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [bytes, type, isForBrowser]);
  if (!isForBrowser) return <PictureFromService client={client} picture={picture} maxHeight="60vh" />;
  return url ? <img src={url} alt={file.filename} style={{ maxHeight: '60vh', maxWidth: '100%' }} onError={() => setIsRefused(true)} /> : null;
}

function FileContent({ client, file, bytes }: { readonly client: GoodVibesClient; readonly file: MailAttachment; readonly bytes: FileBytes }) {
  const kind = detectDocumentKind(file.contentType, file.filename);
  const picture = pictureTypeOf(bytes) !== undefined || /^image\//i.test(file.contentType);
  const text = useMemo(() => (kind || picture ? undefined : fileText(bytes, file.contentType)), [bytes, file.contentType, kind, picture]);
  if (kind) {
    return (
      <Suspense fallback={<div className="gv-muted">Loading…</div>}>
        <DocumentArtifactViewer kind={kind} title={file.filename} file={bytes} />
      </Suspense>
    );
  }
  if (picture) return <Picture client={client} file={file} bytes={bytes} />;
  return text === undefined ? <div className="gv-muted">This file holds no text that can be shown.</div> : <TextOfFile text={text} />;
}

function OpenedFile({ client, file, isDownloading, onDownload, onClose }: {
  readonly client: GoodVibesClient;
  readonly file: MailAttachment;
  readonly isDownloading: boolean;
  readonly onDownload: (bytes?: FileBytes) => void;
  readonly onClose: () => void;
}) {
  const [bytes, setBytes] = useState<FileBytes>();
  const [error, setError] = useState<string>();
  const isPdf = detectDocumentKind(file.contentType, file.filename) === 'pdf';
  // Its pages come one by one, and the whole file only for a download.
  const staysThere = isPdf || isForService(file);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, onEscape: onClose });
  useEffect(() => {
    if (staysThere) return undefined;
    let closed = false;
    readMailFile(client, file.id).then(
      (read) => { if (!closed) setBytes(read); },
      (err) => { if (!closed) setError(errMsg(err)); },
    );
    return () => { closed = true; };
  }, [client, file.id, staysThere]);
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
              disabled={isDownloading || (!staysThere && !bytes)}
              onClick={() => onDownload(bytes)}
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
          ) : staysThere ? <PictureFromService client={client} picture={fromService(file)} maxHeight="60vh" />
            : error !== undefined ? <div className="gv-banner-warn" role="alert">{error}</div>
            : bytes ? <FileContent client={client} file={file} bytes={bytes} />
            : <div className="gv-muted">Fetching the file…</div>}
        </div>
      </div>
    </div>,
    portalTarget,
  );
}

/** The pictures of an open mail come one after the other: each is a connection to the mail server of its own. */
let picturesOnTheWay: Promise<unknown> = Promise.resolve();

/**
 * A picture in a mail, fetched once it is scrolled to, if that takes no passkey. Where it doesn't come, its name and
 * its buttons are still there.
 */
function PictureInMail({ client, file }: { readonly client: GoodVibesClient; readonly file: MailAttachment }) {
  const [bytes, setBytes] = useState<FileBytes>();
  const [isThere, setIsThere] = useState(false);
  // The list of mails comes anew now and then, with the same files.
  const [picture] = useState(() => fromService(file));
  const staysThere = isForService(file);
  const placeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    let closed = false;
    const quiet = unwrapStepUpRawClient(client);
    const fetchIt = async (): Promise<void> => {
      if (closed) return;
      if (staysThere) {
        // One that fails says why where it would stand.
        const isShown = await readPage(quiet, picture, 1).then(() => true, (err: unknown) => !isPasskeyMissing(err));
        if (!closed) setIsThere(isShown);
      } else {
        const read = await readMailFile(quiet, file.id);
        if (!closed) setBytes(read);
      }
    };
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      picturesOnTheWay = picturesOnTheWay.then(fetchIt).catch(() => {});
    });
    if (placeRef.current) seen.observe(placeRef.current);
    return () => {
      closed = true;
      seen.disconnect();
    };
  }, [client, file.id, staysThere, picture]);
  return (
    <div ref={placeRef}>
      {isThere && <PictureFromService client={client} picture={picture} maxHeight="60vh" />}
      {bytes && pictureTypeOf(bytes) && <Picture client={client} file={file} bytes={bytes} />}
    </div>
  );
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

  const download = async (file: MailAttachment, read?: FileBytes): Promise<void> => {
    setDownloading((ids) => new Set(ids).add(file.id));
    try {
      const bytes = read ?? await readMailFile(client, file.id);
      await saveFile(file.filename, new Blob([bytes], { type: 'application/octet-stream' }), onNotify);
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    } finally {
      setDownloading((ids) => new Set([...ids].filter((id) => id !== file.id)));
    }
  };

  return (
    <>
      <ul aria-label="Attachments" style={{ listStyle: 'none', margin: 0, padding: 0, fontSize: 12, display: 'grid', gap: 4 }}>
        {attachments.map((a) => (
          <li key={a.id}>
            {showPictures && isPicture(a) && <PictureInMail client={client} file={a} />}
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
                    onClick={() => void download(a)}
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
          onDownload={(bytes) => void download(opened, bytes)}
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
