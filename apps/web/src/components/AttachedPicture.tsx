import { useEffect, useState, useSyncExternalStore } from 'react';
import { ChevronLeft, ChevronRight, Paperclip } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { pictureTypeOf } from '@goodvibes/documents/picture-types';
import { useActiveClientStore } from '../lib/client-store.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeAtob } from '../lib/safe-browser.ts';
import { isSafeAttachmentImageMime } from './MarkdownMessage.tsx';

/** So much of a file in base64 says what kind of picture it is. */
const HEAD_CHARS = 172;
/** Reading a file with many pages takes long the first time. */
const READ_TIMEOUT_MS = 5 * 60_000;

/** The kind of an attached picture, by what is in it: many come without a kind, or with a wrong one. */
export function attachedPictureType({ mimeType, dataBase64 }: Pick<AttachmentRecord, 'mimeType' | 'dataBase64'>): string | undefined {
  if (typeof dataBase64 !== 'string' || !dataBase64) return undefined;
  const head = safeAtob(dataBase64.slice(0, HEAD_CHARS));
  const type = head === null ? undefined : pictureTypeOf(Uint8Array.from(head, (letter) => letter.charCodeAt(0)));
  if (type) return type;
  return isSafeAttachmentImageMime(mimeType) ? mimeType.trim() : undefined;
}

interface PicturePage {
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly pageCount: number;
}

const readPages = new WeakMap<AttachmentRecord, Map<number, Promise<PicturePage>>>();

export interface AttachedPictureProps {
  readonly client: GoodVibesClient | null | undefined;
  readonly sessionId: string;
  readonly messageId: string;
  readonly attachment: AttachmentRecord;
  readonly maxHeight: number | string;
}

function readPage({ client, sessionId, messageId, attachment }: AttachedPictureProps & { readonly client: GoodVibesClient }, page: number): Promise<PicturePage> {
  const pages = readPages.get(attachment) ?? new Map<number, Promise<PicturePage>>();
  readPages.set(attachment, pages);
  const known = pages.get(page);
  if (known) return known;
  const reading = client.call<PicturePage>(
    'session.attachedPicture',
    { sessionId, messageId, attachmentId: attachment.id, page },
    { timeoutMs: READ_TIMEOUT_MS },
  );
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
function PictureFromService(props: AttachedPictureProps) {
  const { client, attachment, maxHeight } = props;
  const [page, setPage] = useState(1);
  const [shown, setShown] = useState<PicturePage & { readonly page: number } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const isConnected = useIsConnected();

  useEffect(() => {
    if (!client || !isConnected) return undefined;
    let isWanted = true;
    setProblem(null);
    readPage({ ...props, client }, page).then(
      (picture) => { if (isWanted) setShown({ ...picture, page }); },
      (err: unknown) => { if (isWanted) setProblem(errMsg(err)); },
    );
    return () => { isWanted = false; };
  }, [client, isConnected, attachment, page]);

  if (!shown) {
    return (
      <span className="gv-pill">
        <Paperclip size={11} /> {attachment.name}{problem === null ? '' : ` can't be shown here: ${problem}`}
      </span>
    );
  }
  const onError = (): void => {
    setShown(null);
    setProblem('It is damaged.');
  };
  const picture = <Picture {...shown} name={attachment.name} maxHeight={maxHeight} onError={onError} />;
  if (shown.pageCount === 1) return picture;
  return (
    <div className="gv-dest-stack" style={{ gap: 6, alignItems: 'flex-start' }} aria-busy={shown.page !== page}>
      {picture}
      <div className="gv-row" style={{ gap: 6 }}>
        <button type="button" className="gv-btn" aria-label={`Previous page of ${attachment.name}`} disabled={page <= 1} onClick={() => setPage(page - 1)}>
          <ChevronLeft size={12} /> Prev
        </button>
        <span className="gv-pill gv-mono">Page {page} of {shown.pageCount}</span>
        <button type="button" className="gv-btn" aria-label={`Next page of ${attachment.name}`} disabled={page >= shown.pageCount} onClick={() => setPage(page + 1)}>
          Next <ChevronRight size={12} />
        </button>
      </div>
      {problem !== null && <span className="gv-text-danger">Page {page} can't be shown here: {problem}</span>}
    </div>
  );
}

/** A picture attached to a message, of any kind the service reads. */
export function AttachedPicture(props: AttachedPictureProps) {
  const { attachment, maxHeight } = props;
  const [isRefused, setIsRefused] = useState(false);
  const type = attachedPictureType(attachment);
  // Not every browser shows every one of these.
  if (isSafeAttachmentImageMime(type) && type && attachment.dataBase64 && !isRefused) {
    return <Picture mimeType={type} dataBase64={attachment.dataBase64} name={attachment.name} maxHeight={maxHeight} onError={() => setIsRefused(true)} />;
  }
  return <PictureFromService {...props} />;
}
