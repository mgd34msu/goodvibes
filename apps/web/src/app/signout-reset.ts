import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { forgetBegunCommits } from '../lib/begun-commits.ts';
import { HOST_OF_WINDOW, isDesktopShell } from '../lib/desktop-bridge.ts';
import { forgetAllDrafts } from '../lib/kept-drafts.ts';
import { forgetKeptForms } from '../lib/kept-form.ts';
import { clearPluginUiState } from '../lib/plugin-ui-state.ts';
import { forgetAllRelayPairings } from '../lib/relay-pairings.ts';
import { safeRemoveSessionStorage, safeSetSessionStorage } from '../lib/safe-browser.ts';
import { clearCachedStepUpWsTickets } from '../lib/step-up-rpc.ts';
import { forgetAllUnsentMails } from '../lib/unsent-mail.ts';

export const TURN_FAILURES_STORAGE_KEY = 'gv_last_failure_by_session';

export interface SignOutResetHooks {
  readonly detachClient: () => GoodVibesClient | null;
  readonly detachPoolClients?: (() => readonly GoodVibesClient[]) | undefined;
  readonly resetUiState: () => void;
  readonly onLogoutDone?: (() => void) | undefined;
}

/**
 * Shared sign-out wipe routine used by `App.tsx`: detaches the active client
 * subscription before `logout()` (preventing `disconnect()` from re-hydrating
 * stale state), revokes ALL active & standby pooled environments best-effort,
 * resets projected UI state, removes auth/failure storage, and ALWAYS invokes
 * `onLogoutDone` (disposing the pool) even if `prevClient` is null or `logout()` rejects.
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
  forgetAllUnsentMails();
  forgetBegunCommits();
  forgetKeptForms();
  forgetAllRelayPairings();

  const clientsToLogout: GoodVibesClient[] = [];
  const seen = new Set<GoodVibesClient>();
  if (prevClient) {
    seen.add(prevClient);
    clientsToLogout.push(prevClient);
  }
  for (const c of extraClients) {
    if (c && !seen.has(c)) {
      seen.add(c);
      clientsToLogout.push(c);
    }
  }

  if (clientsToLogout.length === 0) {
    hooks.onLogoutDone?.();
    return;
  }

  const startLogout = (client: GoodVibesClient): Promise<void> => {
    try {
      return client.logout();
    } catch (err) {
      return Promise.reject(err);
    }
  };

  if (clientsToLogout.length === 1) {
    void startLogout(clientsToLogout[0]!)
      .finally(() => {
        hooks.onLogoutDone?.();
      })
      .catch(() => {
        // Best-effort server logout; swallow rejection to avoid unhandled rejections
      });
    return;
  }

  void Promise.allSettled(clientsToLogout.map(startLogout)).finally(() => {
    hooks.onLogoutDone?.();
  });
}
