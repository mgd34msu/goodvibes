import { useEffect, useState, useSyncExternalStore } from 'react';
import { ChevronLeft, ChevronRight, Paperclip } from 'lucide-react';
import { whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { pictureTypeOf } from '@goodvibes/documents/picture-types';
import type { Asker } from '../lib/sequential-passkey.ts';
import { useActiveClientStore } from '../lib/client-store.ts';
import { safeAtob } from '../lib/file-bytes.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isSafeAttachmentImageMime } from './MarkdownMessage.tsx';

/** So much of a file in base64 says what kind of picture it is. */
const HEAD_CHARS = 172;

/** The kind of an attached picture, by what is in it: many come without a kind, or with a wrong one. */
export function attachedPictureType({ mimeType, dataBase64, storedAs }: Pick<AttachmentRecord, 'mimeType' | 'dataBase64' | 'storedAs'>): string | undefined {
  // The service has looked into it.
  if (storedAs !== undefined) return mimeType.startsWith('image/') ? mimeType : undefined;
  if (typeof dataBase64 !== 'string' || !dataBase64) return undefined;
  const head = safeAtob(dataBase64.slice(0, HEAD_CHARS));
  const type = head === null ? undefined : pictureTypeOf(Uint8Array.from(head, (letter) => letter.charCodeAt(0)));
  if (type) return type;
  return isSafeAttachmentImageMime(mimeType) ? mimeType.trim() : undefined;
}

/** A page, or why it can't be shown. */
type PicturePage = { readonly pageCount: number } & ({ readonly mimeType: string; readonly dataBase64: string } | { readonly problem: string });

/** A picture the service has, which makes a PNG or JPEG of each of its pages. */
export interface ServicePicture {
  readonly name: string;
  /** What was read of the picture is kept as long as this is. */
  readonly file: object;
  readonly read: (client: Asker, page: number) => Promise<PicturePage>;
}

const readPages = new WeakMap<object, Map<number, Promise<PicturePage>>>();

export interface AttachedPictureProps {
  readonly client: GoodVibesClient | null | undefined;
  readonly sessionId: string;
  readonly messageId: string;
  readonly attachment: AttachmentRecord;
  readonly maxHeight: number | string;
}

export function readPage(client: Asker, { file, read }: ServicePicture, page: number): Promise<PicturePage> {
  const pages = readPages.get(file) ?? new Map<number, Promise<PicturePage>>();
  readPages.set(file, pages);
  const known = pages.get(page);
  if (known) return known;
  const reading = read(client, page);
  pages.set(page, reading);
  reading.catch(() => pages.delete(page));
  return reading;
}

const noChanges = (): (() => void) => () => {};

export function useIsConnected(): boolean {
  const store = useActiveClientStore();
  const isConnected = (): boolean => store === null || store.getSnapshot().connection === 'connected';
  return useSyncExternalStore(store?.subscribe ?? noChanges, isConnected, isConnected);
}

function Picture({ mimeType, dataBase64, name, maxHeight, onError }: {
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly name: string;
  readonly maxHeight: number | string;
  readonly onError?: (() => void) | undefined;
}) {
  return (
    <img
      src={`data:${mimeType};base64,${dataBase64}`}
      alt={name}
      onError={onError}
      style={{ maxHeight, maxWidth: '100%', borderRadius: 8, border: '1px solid var(--line)' }}
    />
  );
}

/** For a kind the browser does not show: the service makes a PNG or JPEG of each page. */
export function PictureFromService({ client, picture, maxHeight }: {
  readonly client: GoodVibesClient | null | undefined;
  readonly picture: ServicePicture;
  readonly maxHeight: number | string;
}) {
  const { name, file } = picture;
  const [page, setPage] = useState(1);
  const [shown, setShown] = useState<PicturePage & { readonly page: number } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const isConnected = useIsConnected();

  useEffect(() => {
    if (!client || !isConnected) return undefined;
    let isWanted = true;
    setProblem(null);
    readPage(client, picture, page).then(
      (read) => { if (isWanted) setShown({ ...read, page }); },
      (err: unknown) => { if (isWanted) setProblem(errMsg(err)); },
    );
    return () => { isWanted = false; };
  }, [client, isConnected, file, page]);

  if (!shown) {
    return (
      <span className="gv-pill" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
        <Paperclip size={11} style={{ flexShrink: 0 }} /> {problem === null ? name : whyNotDone(`${name} can't be shown here`, problem)}
      </span>
    );
  }
  const { pageCount } = shown;
  const onError = (): void => { setShown({ page: shown.page, pageCount, problem: 'It is damaged.' }); };
  const image = 'problem' in shown ? (
    <span className="gv-pill" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
      <Paperclip size={11} style={{ flexShrink: 0 }} /> {pageCount === 1 ? name : `Page ${shown.page} of ${name}`} can't be shown here: {shown.problem}
    </span>
  ) : <Picture {...shown} name={name} maxHeight={maxHeight} onError={onError} />;
  if (pageCount === 1) return image;
  return (
    <div className="gv-dest-stack" style={{ gap: 6, alignItems: 'flex-start' }} aria-busy={shown.page !== page}>
      {image}
      <div className="gv-row" style={{ gap: 6 }}>
        <button type="button" className="gv-btn" aria-label={`Previous page of ${name}`} disabled={page <= 1} onClick={() => setPage(page - 1)}>
          <ChevronLeft size={12} /> Prev
        </button>
        <span className="gv-pill gv-mono">Page {page} of {pageCount}</span>
        <button type="button" className="gv-btn" aria-label={`Next page of ${name}`} disabled={page >= pageCount} onClick={() => setPage(page + 1)}>
          Next <ChevronRight size={12} />
        </button>
      </div>
      {problem !== null && <span className="gv-text-danger">{whyNotDone(`Page ${page} can't be shown here`, problem)}</span>}
    </div>
  );
}

/** A picture attached to a message, of any kind the service reads. */
export function AttachedPicture({ client, sessionId, messageId, attachment, maxHeight }: AttachedPictureProps) {
  const [isRefused, setIsRefused] = useState(false);
  const type = attachedPictureType(attachment);
  // Not every browser shows every one of these.
  if (isSafeAttachmentImageMime(type) && type && attachment.dataBase64 && !isRefused) {
    return <Picture mimeType={type} dataBase64={attachment.dataBase64} name={attachment.name} maxHeight={maxHeight} onError={() => setIsRefused(true)} />;
  }
  const picture: ServicePicture = {
    name: attachment.name,
    file: attachment,
    read: (service, page) => service.call('session.attachedPicture', { sessionId, messageId, attachmentId: attachment.id, page }),
  };
  return <PictureFromService client={client} picture={picture} maxHeight={maxHeight} />;
}
