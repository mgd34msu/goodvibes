/** The windows onto the browser that are open on this page, one for each chat. One that has taken over keeps the browser while another chat is shown. */
import { PageLook } from '@goodvibes/client-runtime/browser-page-view';
import type { Caller } from '@goodvibes/client-runtime/chunked-file-transfer';
import type { BrowserLook } from '@goodvibes/contracts/browser-view';
import { safeBase64UrlToUint8Array } from './file-bytes.ts';
import { safeGetSessionStorage, safeRemoveSessionStorage, safeSetSessionStorage } from './safe-browser.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

export type WebLook = PageLook<ImageBitmap>;

/** Only while the page is loaded anew. A second window that the browser makes from this one would else be taken for it. */
const KEPT_KEY = 'gv_browsers';

interface KeptLook {
  readonly chat?: string | undefined;
  readonly viewId: string;
  readonly chosen?: BrowserLook['chosen'];
}

function takeKept(): readonly KeptLook[] {
  const kept = safeGetSessionStorage(KEPT_KEY);
  safeRemoveSessionStorage(KEPT_KEY);
  try {
    const looks = JSON.parse(kept ?? '[]') as unknown;
    return Array.isArray(looks) ? looks.filter((each: KeptLook | null) => typeof each?.viewId === 'string') : [];
  } catch {
    return [];
  }
}

const before = takeKept();
/** The chats whose browser was shown before the page was loaded anew. */
export const shownBefore: readonly string[] = before.flatMap(({ chat }) => (chat === undefined ? [] : [chat]));

const open = new Map<string, { readonly client: Caller; readonly look: WebLook }>();

async function readImage(data: string, type: string): Promise<ImageBitmap> {
  const bytes = safeBase64UrlToUint8Array(data);
  if (!bytes) throw new Error('This is no picture.');
  return createImageBitmap(new Blob([bytes], { type }));
}

function newId(): string {
  // `crypto.randomUUID` is missing on pages opened over plain http.
  return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The window onto the browser of a chat, or onto the pages that no chat has opened. */
export function lookAt(client: Caller, chat: string | undefined): WebLook {
  const raw = unwrapStepUpRawClient(client);
  const known = open.get(chat ?? '');
  if (known?.client === raw) return known.look;
  known?.look.leave();
  const kept = known ? undefined : before.find((each) => each.chat === chat);
  const look: WebLook = new PageLook({
    client: raw,
    chat,
    viewId: kept?.viewId ?? newId(),
    chosen: kept?.chosen,
    read: readImage,
    drop: (image) => image.close(),
  });
  open.set(chat ?? '', { client: raw, look });
  keepWhenLeft();
  return look;
}

let isKept = false;

/** What is open here comes back when the page is loaded anew. */
function keepWhenLeft(): void {
  if (isKept) return;
  isKept = true;
  window.addEventListener('pagehide', () => {
    if (open.size === 0) return;
    const looks: KeptLook[] = [...open.values()].map(({ look: { chat, viewId, chosen } }) => ({ chat, viewId, chosen }));
    safeSetSessionStorage(KEPT_KEY, JSON.stringify(looks));
    for (const { look } of open.values()) look.leave(true);
  });
  window.addEventListener('pageshow', ({ persisted }) => {
    if (persisted) safeRemoveSessionStorage(KEPT_KEY);
  });
}

export const hasTakenOver = (chat: string | undefined): boolean => open.get(chat ?? '')?.look.isInControl === true;

/** The window is closed. When it had the browser, the agent goes on. */
export function closeLook(chat: string | undefined): void {
  open.get(chat ?? '')?.look.leave();
  open.delete(chat ?? '');
}
