import type { NotConnectedError, ParsedRelayPairingPayload } from '@goodvibes/client-runtime';
import { ConnectionGate } from '../components/Overlays.tsx';
import { Spark } from '../components/Spark.tsx';
import type { ResolvedDaemonConnection } from '../lib/desktop-bridge.ts';
import { performSignOutReset, type SignOutResetHooks } from './signout-reset.ts';

export { performSignOutReset, type SignOutResetHooks };

export interface SignedOutGateProps {
  readonly connection: string;
  readonly lastError?: NotConnectedError | undefined;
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
            What this browser kept of your chats is gone from it. To come back, connect above with a token or a pairing code.
          </p>
        </div>
      </main>
    </div>
  );
}
