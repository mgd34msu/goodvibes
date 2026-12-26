/**
 * Whether this page was opened with a share link. It keeps to the sign-in of the link then, also when it is loaded anew and
 * when the service was started again: on the owner's computer it doesn't become the owner's own page.
 */
import {
  safeGetLocalStorage,
  safeGetSessionStorage,
  safeRemoveLocalStorage,
  safeRemoveSessionStorage,
  safeSetLocalStorage,
  safeSetSessionStorage,
} from './safe-browser.ts';

const PAGE_KEY = 'gv_share_page';
/** Until when the link lets this browser in. A tab opened later can join with it. */
const BROWSER_KEY = 'gv_share_until';

/** `opened`: the link is being checked. `joined`: it has let the page in. */
export type SharePageState = 'opened' | 'joined';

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

export const keepShareSignIn = (until: number): void => { safeSetLocalStorage(BROWSER_KEY, String(until)); };

export const hasShareSignIn = (): boolean => Number(safeGetLocalStorage(BROWSER_KEY)) > Date.now();

export const forgetShareSignIn = (): void => { safeRemoveLocalStorage(BROWSER_KEY); };
