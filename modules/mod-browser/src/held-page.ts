/**
 * While a page opens a window, Chromium holds every page in the same process still for a moment, also those of other
 * chats. What is pressed or typed there meanwhile reaches nobody, although the script that does it is told it went well.
 */
const HELD = '__gv_held';

/** How soon it is tried again. A page is held for a tenth of a second or so. */
export const HELD_CHECK_MS = 20;

/** Does what the expression does only when the page can take it, and says otherwise that it is held. */
export const unlessHeld = (expression: string): string =>
  `(() => { let heard = false; const probe = new AbortController(); probe.signal.addEventListener('abort', () => { heard = true; }); probe.abort(); return heard; })() ? (${expression}) : ${JSON.stringify(HELD)}`;

export const isHeld = (evalRes: Record<string, unknown>): boolean =>
  (evalRes['result'] as { readonly value?: unknown } | undefined)?.value === HELD;

/** Nothing was pressed or typed. */
export class PageHeldError extends Error {
  constructor() {
    super('The page did not react, so nothing was done on it. Look at it again with browser_snapshot, then try once more.');
    this.name = 'PageHeldError';
  }
}
