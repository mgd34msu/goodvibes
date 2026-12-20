import type { GoodVibesClient, ParsedRelayPairingPayload } from '@goodvibes/client-runtime';
import { ConnectionGate } from '../components/Overlays.tsx';
import { Spark } from '../components/Spark.tsx';
import type { ResolvedDaemonConnection } from '../lib/desktop-bridge.ts';
import { safeRemoveSessionStorage } from '../lib/safe-browser.ts';
import { clearCachedStepUpWsTickets } from '../lib/step-up-rpc.ts';
import { clearPersistedTurnFailures } from '../lib/turn-failure.ts';

export interface SignedOutGateProps {
  readonly connection: string;
  readonly lastError?: string | undefined;
  readonly initialPairCode?: string | undefined;
  readonly initialDaemonUrl?: string | undefined;
  readonly crossOriginWarning?: boolean | undefined;
  readonly blockedExternalNotice?: ResolvedDaemonConnection['blockedExternalWs'];
  readonly onDismissPair?: (() => void) | undefined;
  readonly onDismissBlockedExternal: () => void;
  readonly onReconnect: (wsUrl: string, token: string) => void;
  readonly onReconnectRelay?: ((relay: ParsedRelayPairingPayload, token: string) => void) | undefined;
}

/**
 * Isolated signed-out surface rendered instead of the workspace shell so no
 * sidebar, chats, approvals, projects, or inspector remain visible behind ConnectionGate.
 */
export function SignedOutGate(props: SignedOutGateProps) {
  return (
    <div className="gv-shell sidebar-collapsed" data-signed-out="true">
      <main className="gv-main">
        <header className="gv-topbar">
          <div className="gv-topbar-group">
            <span className="gv-brand-name"><Spark size={18} /><strong>GoodVibes</strong></span>
            <span className="gv-pill">signed out</span>
          </div>
        </header>
        <ConnectionGate
          connection={props.connection}
          lastError={props.lastError}
          initialPairCode={props.initialPairCode}
          initialDaemonUrl={props.initialDaemonUrl}
          crossOriginWarning={props.crossOriginWarning}
          blockedExternalNotice={props.blockedExternalNotice}
          onDismissPair={props.onDismissPair}
          onDismissBlockedExternal={props.onDismissBlockedExternal}
          onReconnect={props.onReconnect}
          onReconnectRelay={props.onReconnectRelay}
        />
        <div className="gv-empty-hero" style={{ marginTop: 'auto', marginBottom: 'auto', padding: 24 }}>
          <div className="gv-hero-gem"><Spark size={28} /></div>
          <h2 className="gv-greeting-title">Signed out of GoodVibes</h2>
          <p className="gv-muted">
            Your browser session has been revoked and local workspace state has been cleared. Reconnect with a bearer token or pairing code above.
          </p>
        </div>
      </main>
    </div>
  );
}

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
  clearCachedStepUpWsTickets();
  clearPersistedTurnFailures();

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
