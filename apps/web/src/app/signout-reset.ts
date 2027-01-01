import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { HOST_OF_WINDOW, isDesktopShell } from '../lib/desktop-bridge.ts';
import { forgetAllDrafts } from '../lib/draft-storage.ts';
import { forgetAllWork } from '../lib/storage-keys.ts';
import { voidClosedWindows } from '../lib/draft-copies.ts';
import { clearPluginUiState } from '../lib/plugin-ui-state.ts';
import { forgetAnswers } from '../lib/pooled-machines.ts';
import { forgetAllPairings, tellOtherTabs } from '../lib/relay-pairings.ts';
import { safeRemoveSessionStorage, safeSetSessionStorage } from '../lib/safe-browser.ts';
import { endSignIns } from '../lib/sign-out.ts';
import { clearCachedStepUpWsTickets } from '../lib/step-up-rpc.ts';

export const TURN_FAILURES_STORAGE_KEY = 'gv_last_failure_by_session';

export interface SignOutResetHooks {
  readonly detachClient: () => GoodVibesClient | null;
  readonly detachPoolClients?: (() => readonly GoodVibesClient[]) | undefined;
  readonly resetUiState: () => void;
  /** That one ends the cookie. By the time this tab hears of it, the browser can have a new one. */
  readonly isToldByOtherTab?: boolean | undefined;
  /** A link let this page in, so the cookie that is ended is not that of the other pages. */
  readonly isByLink?: boolean | undefined;
  /** What the link gave is on the screen, and only that ends: the pairings of the browser go on, here and in its other pages. */
  readonly isLinkOnly?: boolean | undefined;
  /** Nothing is left here of what this browser was signed in with. */
  readonly onSignedOut?: (() => void) | undefined;
  /** A service could not be told yet. It is told as soon as it answers. */
  readonly onNotReached?: (() => void) | undefined;
}

/**
 * Wipes what this browser holds and ends its sign-ins in the service: that of the client on the screen and those of the other
 * connections of the page. The client is detached before its `logout()`, whose last state would come back on the screen.
 */
export function performSignOutReset(hooks: SignOutResetHooks): void {
  const prevClient = hooks.detachClient();
  const extraClients = hooks.detachPoolClients?.() ?? [];
  hooks.resetUiState();
  safeRemoveSessionStorage('gv_ws_url');
  safeRemoveSessionStorage('gv_ws_token');
  safeRemoveSessionStorage('gv_env_id');
  safeRemoveSessionStorage('gv_env_label');
  // The keys of the hosts go with the pairings, so the window doesn't go to one by itself
  if (isDesktopShell()) safeSetSessionStorage(HOST_OF_WINDOW, '');
  clearCachedStepUpWsTickets();
  safeRemoveSessionStorage(TURN_FAILURES_STORAGE_KEY);
  clearPluginUiState();
  forgetAllDrafts();
  forgetAllWork();
  if (!hooks.isLinkOnly) forgetAllPairings();
  forgetAnswers();
  voidClosedWindows();
  if (!hooks.isToldByOtherTab && !hooks.isLinkOnly) tellOtherTabs(hooks.isByLink);

  const clients = new Set([...(prevClient ? [prevClient] : []), ...extraClients]);
  const signIns = [...clients].flatMap((client) => client.logout() ?? []).filter(({ token }) => !hooks.isLinkOnly || !token);
  endSignIns(signIns, { withCookie: !hooks.isToldByOtherTab, onNotReached: hooks.onNotReached });
  hooks.onSignedOut?.();
}
