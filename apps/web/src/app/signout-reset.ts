import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { HOST_OF_WINDOW, isDesktopShell } from '../lib/desktop-bridge.ts';
import { forgetAllDrafts, forgetDraftsOf } from '../lib/kept-drafts.ts';
import { forgetWorkOf } from '../lib/kept-names.ts';
import { hearWindows, tellWindows, voidClosedWindows } from '../lib/own-copies.ts';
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
  /** Nothing is left here of what this browser was signed in with. */
  readonly onSignedOut?: (() => void) | undefined;
  /** A service could not be told yet. It is told as soon as it answers. */
  readonly onNotReached?: (() => void) | undefined;
}

/**
 * A computer has removed this device: what is kept here of its chats, mails, forms and commits goes. What is of another one stays.
 * @param serviceId nothing when the page is connected to it another way: what was typed in its chats stays then
 * @param hasOthers for what nobody knows the computer of
 */
export async function forgetComputer(environmentId: string, serviceId: string | undefined, hasOthers: boolean): Promise<void> {
  voidClosedWindows();
  tellWindows(REMOVED + environmentId, [serviceId, hasOthers]);
  await forgetHere(environmentId, serviceId, hasOthers);
}

const REMOVED = 'removed:';

async function forgetHere(environmentId: string, serviceId: string | undefined, hasOthers: boolean): Promise<void> {
  clearPluginUiState(environmentId);
  forgetWorkOf(environmentId);
  forgetAnswers(environmentId);
  if (serviceId) await forgetDraftsOf(environmentId, serviceId, hasOthers);
}

/**
 * Forgets with the other windows what they are told of there, as this one can still hold what was typed for a computer that it
 * isn't connected to now.
 * @param isConnected whether it is, and hears by itself then
 * @returns what ends it
 */
export const forgetWithOthers = (isConnected: (environmentId: string, serviceId: string | undefined) => boolean): (() => void) =>
  hearWindows(REMOVED, (key, told) => {
    const environmentId = key.slice(REMOVED.length);
    const [serviceId, hasOthers] = told as readonly [string | undefined, boolean];
    if (!isConnected(environmentId, serviceId)) void forgetHere(environmentId, serviceId, hasOthers);
  });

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
  forgetWorkOf();
  forgetAllPairings();
  forgetAnswers();
  voidClosedWindows();
  if (!hooks.isToldByOtherTab) tellOtherTabs();

  const clients = new Set([...(prevClient ? [prevClient] : []), ...extraClients]);
  const signIns = [...clients].flatMap((client) => client.logout() ?? []);
  endSignIns(signIns, { withCookie: !hooks.isToldByOtherTab, onNotReached: hooks.onNotReached });
  hooks.onSignedOut?.();
}
