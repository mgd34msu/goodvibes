/**
 * Whether this page was opened with a share link. It keeps to the sign-in of the link then, also when it is loaded anew and
 * when the service was started again: on the owner's computer it doesn't become the owner's own page.
 */
import { newIdempotencyKey } from '@goodvibes/client-runtime';
import {
  safeGetLocalStorage,
  safeGetSessionStorage,
  safeRemoveLocalStorage,
  safeRemoveSessionStorage,
  safeSetLocalStorage,
  safeSetSessionStorage,
} from './safe-browser.ts';

const PAGE_KEY = 'gv_share_page';
/** The link that is being opened. Its token is no longer in the address. */
const LINK_KEY = 'gv_share_link';
/** Until when the link lets this browser in. A tab opened later can join with it. */
const BROWSER_KEY = 'gv_share_until';

export const OPENS_LATER = 'This link opens by itself as soon as GoodVibes can be reached.';

/** `opened`: the link is being checked. `joined`: it has let the page in. */
export type SharePageState = 'opened' | 'joined';

export interface ShareLinkToOpen {
  readonly token: string;
  /** The same each time the link is asked for, so that it counts as opened once. */
  readonly openingId: string;
}

let state: SharePageState | undefined;

export function sharePageState(): SharePageState | undefined {
  if (state) return state;
  const kept = safeGetSessionStorage(PAGE_KEY);
  return kept === 'opened' || kept === 'joined' ? kept : undefined;
}

export function setSharePageState(next: SharePageState | undefined): void {
  state = next;
  if (next) safeSetSessionStorage(PAGE_KEY, next);
  else safeRemoveSessionStorage(PAGE_KEY);
}

export const isSharePage = (): boolean => sharePageState() === 'joined';

export function keptShareLink(): ShareLinkToOpen | undefined {
  const [openingId, token] = safeGetSessionStorage(LINK_KEY)?.split(' ') ?? [];
  return openingId && token ? { token, openingId } : undefined;
}

/** Keeps it for this tab, which can be loaded again before the link is open, or be given the same link again. */
export function keepShareLink(token: string): ShareLinkToOpen {
  const kept = keptShareLink();
  if (kept?.token === token) return kept;
  const openingId = newIdempotencyKey();
  safeSetSessionStorage(LINK_KEY, `${openingId} ${token}`);
  return { token, openingId };
}

export const forgetShareLink = (): void => { safeRemoveSessionStorage(LINK_KEY); };

export const keepShareSignIn = (until: number): void => { safeSetLocalStorage(BROWSER_KEY, String(until)); };

export const hasShareSignIn = (): boolean => Number(safeGetLocalStorage(BROWSER_KEY)) > Date.now();

export const forgetShareSignIn = (): void => { safeRemoveLocalStorage(BROWSER_KEY); };
