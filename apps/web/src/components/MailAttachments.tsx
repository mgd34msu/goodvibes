import { Fragment, memo, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Download, ExternalLink, Eye, Paperclip, X } from 'lucide-react';
import { MailFileOpening, readMailFile, type GoodVibesClient } from '@goodvibes/client-runtime';
import { fileSizeText, fileText, mailPieces } from '@goodvibes/contracts';
import { pictureTypeOf } from '@goodvibes/documents/picture-types';
import { askingInTurn } from '../lib/asking-in-turn.ts';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { detectDocumentKind } from '../lib/document-kind.ts';
import { lazy } from '../lib/lazy-part.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { isRead, READ, readingAfter, type Reading } from '../lib/readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { saveFile } from '../lib/save-file.ts';
import { pdfOfMail } from '../lib/shown-pdf.ts';
import { isStepUpCancelledError, unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { PictureFromService, readPage, useIsConnected, type ServicePicture } from './AttachedPicture.tsx';
import { isSafeAttachmentImageMime } from './MarkdownMessage.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { textBlocks } from './TextInBlocks.tsx';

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

const fromService = (file: MailAttachment, opening: MailFileOpening): ServicePicture => ({
  name: file.filename,
  file,
  read: (client, page) => opening.ask(client, 'email.attachments.picture', { attachmentId: file.id, page }),
});

/** For files that are shown with one press: they stay open as long as they are on the page. */
function useOpening(client: GoodVibesClient | null, files: readonly MailAttachment[]): MailFileOpening {
  const ids = files.map((file) => file.id);
  const opening = useMemo(() => new MailFileOpening(ids), [client, ids.join(' ')]);
  useEffect(() => {
    if (!client) return undefined;
    opening.open();
    return () => opening.close(unwrapStepUpRawClient(client));
  }, [client, opening]);
  return opening;
}

interface ReadFile {
  readonly client: GoodVibesClient;
  readonly file: MailAttachment;
  readonly bytes: FileBytes;
  readonly opening: MailFileOpening;
}

function Picture({ client, file, bytes, opening }: ReadFile) {
  const [url, setUrl] = useState<string>();
  const [isRefused, setIsRefused] = useState(false);
  const known = pictureTypeOf(bytes);
  const type = known ?? /^image\/[\w.+-]+/i.exec(file.contentType)?.[0];
  const isForBrowser = !isRefused && (known === undefined || isSafeAttachmentImageMime(known));
  useEffect(() => {
    if (!isForBrowser) return undefined;
    const made = URL.createObjectURL(new Blob([bytes], type ? { type } : {}));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [bytes, type, isForBrowser]);
  if (!isForBrowser) return <PictureFromService client={client} picture={fromService(file, opening)} maxHeight="60vh" />;
  return url ? <img src={url} alt={file.filename} style={{ maxHeight: '60vh', maxWidth: '100%' }} onError={() => setIsRefused(true)} /> : null;
}

function FileContent({ client, file, bytes, opening }: ReadFile) {
  const kind = detectDocumentKind(file.contentType, file.filename);
  const picture = pictureTypeOf(bytes) !== undefined || /^image\//i.test(file.contentType);
  const text = useMemo(() => (kind || picture ? undefined : fileText(bytes, file.contentType)), [bytes, file.contentType, kind, picture]);
  if (kind) {
    return (
      <Suspense fallback={<div className="gv-muted">Loading…</div>}>
        <DocumentArtifactViewer id={file.id} kind={kind} title={file.filename} file={bytes} />
      </Suspense>
    );
  }
  if (picture) return <Picture client={client} file={file} bytes={bytes} opening={opening} />;
  return text === undefined ? <div className="gv-muted">This file holds no text that can be shown.</div> : <TextOfFile text={text} />;
}

function OpenedFile({ client, file, isDownloading, onDownload, onClose }: {
  readonly client: GoodVibesClient;
  readonly file: MailAttachment;
  readonly isDownloading: boolean;
  readonly onDownload: (read: () => Promise<FileBytes>) => void;
  readonly onClose: () => void;
}) {
  const [bytes, setBytes] = useState<FileBytes>();
  const [error, setError] = useState<string>();
  const opening = useOpening(client, [file]);
  const isPdf = detectDocumentKind(file.contentType, file.filename) === 'pdf';
  // Its pages come one by one, and the whole file only for a download.
  const staysThere = isPdf || isForService(file);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, onEscape: onClose });
  useEffect(() => {
    if (staysThere) return undefined;
    const closed = new AbortController();
    readMailFile(client, file.id, opening, closed.signal).then(
      (read) => { if (!closed.signal.aborted) setBytes(read); },
      (err) => { if (!closed.signal.aborted) setError(errMsg(err)); },
    );
    return () => closed.abort();
  }, [client, file.id, staysThere, opening]);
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
              onClick={() => onDownload(async () => bytes ?? await readMailFile(client, file.id, opening))}
            >
              <Download size={12} /> Download
            </button>
            <button type="button" className="gv-icon-btn" aria-label="Close file" onClick={onClose}><X size={16} /></button>
          </div>
        </div>
        <div className="gv-artifacts-preview">
          {isPdf ? (
            <Suspense fallback={<div className="gv-muted">Loading…</div>}>
              <DocumentArtifactViewer id={file.id} kind="pdf" title={file.filename} pdf={pdfOfMail(client, file, opening)} />
            </Suspense>
          ) : staysThere ? <PictureFromService client={client} picture={fromService(file, opening)} maxHeight="60vh" />
            : error !== undefined ? <div className="gv-banner-warn" role="alert">{error}</div>
            : bytes ? <FileContent client={client} file={file} bytes={bytes} opening={opening} />
            : <div className="gv-muted">Fetching the file…</div>}
        </div>
      </div>
    </div>,
    portalTarget,
  );
}

/** The pictures of an open mail come one after the other: each is a connection to the mail server of its own. */
let picturesOnTheWay: Promise<unknown> = Promise.resolve();

interface PictureOfMail {
  /** Missing while it is on its way. */
  readonly reading?: Reading | undefined;
  /** The list of mails comes anew now and then, with the same files. What was read of this one is kept with it. */
  readonly file: MailAttachment;
  /** Missing for one that stays with the service. */
  readonly bytes?: FileBytes | undefined;
}

interface PicturesOfMail {
  readonly byId: Readonly<Record<string, PictureOfMail | undefined>>;
  /** One for all of them: after a press for the first, the others come by themselves. */
  readonly opening: MailFileOpening;
  readonly load: (files: readonly MailAttachment[], isByPerson: boolean) => void;
}

function usePicturesOfMail(client: GoodVibesClient | null, attachments: readonly MailAttachment[]): PicturesOfMail {
  const opening = useOpening(client, attachments.filter(isPicture));
  const [byId, setById] = useState<PicturesOfMail['byId']>({});
  const isOpen = useRef(false);
  useEffect(() => {
    isOpen.current = true;
    return () => { isOpen.current = false; };
  }, []);
  const load: PicturesOfMail['load'] = (files, isByPerson) => {
    if (!client) return;
    const from = isByPerson ? askingInTurn(client) : unwrapStepUpRawClient(client);
    const take = (picture: PictureOfMail): void => setById((all) => ({ ...all, [picture.file.id]: picture }));
    const fetchIt = async (file: MailAttachment): Promise<void> => {
      if (!isOpen.current) return;
      try {
        if (isForService(file)) await readPage(from, fromService(file, opening), 1);
        const bytes = isForService(file) ? undefined : await readMailFile(from, file.id, opening);
        take({ file, bytes, reading: READ });
      } catch (err) {
        take({ file, reading: readingAfter(undefined, err, false) });
      }
    };
    for (const file of files) {
      take({ file });
      picturesOnTheWay = picturesOnTheWay.then(() => fetchIt(file));
    }
  };
  return { byId, opening, load };
}

/** Says once why pictures of the mail are missing, with the button that helps. */
function MissingPictures({ files, pictures: { byId, load } }: {
  readonly files: readonly MailAttachment[];
  readonly pictures: PicturesOfMail;
}) {
  const missing = new Map<string, { readonly reading: Reading; readonly files: MailAttachment[] }>();
  for (const file of files) {
    const reading = byId[file.id]?.reading;
    if (!reading || isRead(reading)) continue;
    const why = `${reading.waits}:${reading.problem}`;
    const same = missing.get(why) ?? { reading, files: [] };
    same.files.push(file);
    missing.set(why, same);
  }
  return [...missing].map(([why, { reading, files: same }]) => (
    <ReadingLine
      key={why}
      reading={reading}
      what={same.length === 1 && reading.problem !== undefined ? `“${same[0]!.filename}”` : 'Pictures'}
      onLoad={() => load(same, true)}
    />
  ));
}

/** A picture in a mail, fetched once it is scrolled to, and once more when the service is back. */
function PictureInMail({ client, file, pictures: { byId, opening, load } }: {
  readonly client: GoodVibesClient;
  readonly file: MailAttachment;
  readonly pictures: PicturesOfMail;
}) {
  const picture = byId[file.id];
  const isThere = isRead(picture?.reading);
  const isConnected = useIsConnected();
  const placeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (isThere || !isConnected) return undefined;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      load([file], false);
    });
    if (placeRef.current) seen.observe(placeRef.current);
    return () => seen.disconnect();
  }, [client, file.id, isThere, isConnected]);
  return (
    <div ref={placeRef}>
      {picture && !picture.reading && <div className="gv-muted">Loading…</div>}
      {picture && isThere && (picture.bytes === undefined
        ? <PictureFromService client={client} picture={fromService(picture.file, opening)} maxHeight="60vh" />
        : pictureTypeOf(picture.bytes) && <Picture client={client} file={picture.file} bytes={picture.bytes} opening={opening} />)}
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
export function MailAttachments({ client, attachments, pictures, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly attachments?: readonly MailAttachment[] | undefined;
  /** In an open mail, which shows them. */
  readonly pictures?: PicturesOfMail;
  readonly onNotify: Notify;
}) {
  const [opened, setOpened] = useState<MailAttachment>();
  const [downloading, setDownloading] = useState<ReadonlySet<string>>(new Set());
  if (!attachments?.length || !client) return null;

  const download = async (file: MailAttachment, read = (): Promise<FileBytes> => readMailFile(client, file.id)): Promise<void> => {
    setDownloading((ids) => new Set(ids).add(file.id));
    try {
      const bytes = await read();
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
            {pictures && isPicture(a) && <PictureInMail client={client} file={a} pictures={pictures} />}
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
          onDownload={(read) => void download(opened, read)}
          onClose={() => setOpened(undefined)}
        />
      )}
    </>
  );
}

/** Not made again with every key pressed in an answer below it. */
const MailText = memo(function MailText({ text }: { readonly text: string }) {
  return <pre className="gv-text-blocks" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit', margin: 0 }}>{textBlocks(text)}</pre>;
});

/** What an open mail says, with its files where they stand. */
export function MailContent({ client, body, attachments = [], onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly body: string;
  readonly attachments?: readonly MailAttachment[] | undefined;
  readonly onNotify: Notify;
}) {
  const pieces = mailPieces(body, attachments);
  const last = pieces.length - 1;
  const pictures = usePicturesOfMail(client, attachments);
  const show = (files: readonly MailAttachment[]): ReactNode => (
    <MailAttachments client={client} attachments={files} pictures={pictures} onNotify={onNotify} />
  );
  return (
    <>
      <MissingPictures files={attachments} pictures={pictures} />
      {body.trim() ? (
        <div className="gv-code" style={{ maxHeight: '60vh', overflowY: 'auto', display: 'grid', gap: 8 }}>
          {pieces.map(({ text, files }, i) => (
            <Fragment key={i}>
              {text && <MailText text={text} />}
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
