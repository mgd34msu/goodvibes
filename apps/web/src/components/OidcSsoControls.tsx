import { useEffect, useState } from 'react';
import { KeyRound, ShieldCheck, UserX } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { validateDaemonWsUrl } from '../lib/desktop-bridge.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';

export interface OidcStatusSnapshot {
  readonly enabled?: boolean | undefined;
  readonly configured?: boolean | undefined;
  readonly issuer?: string | undefined;
  readonly issuerUrl?: string | undefined;
  readonly providerName?: string | undefined;
  readonly startPath?: string | undefined;
}

export function buildOidcStartUrl(daemonUrl: string, startPath = '/api/auth/oidc/start'): string | null {
  const validated = validateDaemonWsUrl(daemonUrl);
  if (!validated.ok) return null;
  const trimmedPath = startPath.trim();
  if (!trimmedPath || trimmedPath.startsWith('//') || trimmedPath.startsWith('/\\') || /[\x00-\x1f\x7f\\]/.test(trimmedPath)) {
    return null;
  }
  const cleanPath = trimmedPath.startsWith('/') ? trimmedPath : `/${trimmedPath}`;
  return `${validated.httpBaseUrl}${cleanPath}`;
}

export function OidcSsoLoginButton(props: {
  readonly daemonUrl: string;
  readonly client?: GoodVibesClient | null | undefined;
}) {
  const { daemonUrl, client } = props;
  const [oidcStatus, setOidcStatus] = useState<OidcStatusSnapshot | null>(null);

  useEffect(() => {
    let cancelled = false;
    setOidcStatus(null);
    const probe = async (): Promise<void> => {
      if (client) {
        try {
          const res = await client.call<OidcStatusSnapshot>('auth.oidc.status', {});
          if (!cancelled) {
            setOidcStatus(res?.enabled === true ? res : null);
          }
          return;
        } catch {
          // Gracefully ignore when OIDC RPC is unavailable or unauthenticated
        }
      }
      const validated = validateDaemonWsUrl(daemonUrl);
      if (!validated.ok || typeof fetch !== 'function') return;
      try {
        const resp = await fetch(`${validated.httpBaseUrl}/api/auth/oidc/status`, {
          method: 'GET',
          credentials: 'include',
        });
        if (!resp.ok) return;
        const data = (await resp.json()) as OidcStatusSnapshot;
        if (!cancelled) {
          setOidcStatus(data?.enabled === true ? data : null);
        }
      } catch {
        // Gracefully ignore when OIDC is not enabled on this daemon
      }
    };
    void probe();
    return () => { cancelled = true; };
  }, [client, daemonUrl]);

  if (oidcStatus?.enabled !== true) return null;
  const targetUrl = buildOidcStartUrl(daemonUrl, oidcStatus.startPath ?? '/api/auth/oidc/start');
  if (!targetUrl) return null;

  return (
    <a
      className="gv-btn gv-btn-accent"
      href={targetUrl}
      data-testid="oidc-sso-login-btn"
    >
      <KeyRound size={13} /> Sign in with SSO{oidcStatus.providerName ? ` (${oidcStatus.providerName})` : ''}
    </a>
  );
}

export function OidcAdminPanel(props: {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
}) {
  const { client, connected, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [issuer, setIssuer] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [redirectUri, setRedirectUri] = useState('');
  const [revokeUserId, setRevokeUserId] = useState('');
  const [statusJson, setStatusJson] = useState('');

  const hostGuard = useHostEpoch(client, undefined, () => {
    setBusy(false);
    setClientSecret('');
    setRevokeUserId('');
    setStatusJson('');
  });

  const disabled = !client || !connected || busy;

  const run = async (fn: () => Promise<unknown>, okMsg?: string): Promise<void> => {
    if (!client || !connected || busy) return;
    const req = hostGuard.capture();
    setBusy(true);
    try {
      const res = await fn();
      if (!hostGuard.isCurrent(req)) return;
      setStatusJson(JSON.stringify(res, null, 2).slice(0, 3000));
      if (okMsg) onNotify?.(okMsg, 'success');
    } catch (err) {
      if (hostGuard.isCurrent(req) && !isStepUpCancelledError(err)) {
        const msg = errMsg(err);
        setStatusJson(msg);
        onNotify?.(msg, 'error');
      }
    } finally {
      if (hostGuard.isCurrent(req)) setBusy(false);
    }
  };

  return (
    <div className="gv-card" data-testid="oidc-admin-panel">
      <div className="gv-row-between" style={{ marginBottom: 6 }}>
        <span className="gv-row"><ShieldCheck size={14} /> <strong>Self-Hosted OIDC SSO (PKCE + JWKS)</strong></span>
        <button
          type="button"
          className="gv-btn"
          disabled={disabled}
          onClick={() => void run(() => client!.call('auth.oidc.status', {}))}
        >
          Check Status
        </button>
      </div>
      <div className="gv-row-wrap" style={{ gap: 6 }}>
        <label className="gv-row" style={{ gap: 4, fontSize: 12 }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Enable OIDC SSO
        </label>
        <input
          className="gv-input"
          style={{ flex: 1 }}
          placeholder="Issuer URL (https://idp.example.com)"
          value={issuer}
          onChange={(e) => setIssuer(e.target.value)}
        />
        <input
          className="gv-input"
          style={{ flex: 1 }}
          placeholder="Client ID"
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
        />
      </div>
      <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
        <input
          className="gv-input"
          type="password"
          style={{ flex: 1 }}
          placeholder="Client Secret (optional for public PKCE)"
          value={clientSecret}
          onChange={(e) => setClientSecret(e.target.value)}
        />
        <input
          className="gv-input"
          style={{ flex: 1 }}
          placeholder="Redirect URI (https://daemon.example.com/api/auth/oidc/callback)"
          value={redirectUri}
          onChange={(e) => setRedirectUri(e.target.value)}
        />
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={disabled || !issuer.trim() || !clientId.trim() || !redirectUri.trim()}
          onClick={() => {
            const secretToSend = clientSecret.trim();
            setClientSecret('');
            void run(
              () => callWithStepUp('auth.oidc.configure', {
                enabled,
                issuerUrl: issuer.trim(),
                clientId: clientId.trim(),
                redirectUri: redirectUri.trim(),
                ...(secretToSend ? { clientSecret: secretToSend } : {}),
              }),
              'Saved OIDC SSO configuration',
            );
          }}
        >
          Save OIDC Config
        </button>
      </div>
      <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
        <input
          className="gv-input gv-mono"
          style={{ flex: 1 }}
          placeholder="OIDC User ID / Subject to revoke"
          value={revokeUserId}
          onChange={(e) => setRevokeUserId(e.target.value)}
        />
        <button
          type="button"
          className="gv-btn gv-btn-danger"
          disabled={disabled || !revokeUserId.trim()}
          onClick={() => void run(
            () => callWithStepUp('auth.oidc.revokeUser', { userId: revokeUserId.trim() }),
            `Revoked OIDC user ${revokeUserId.trim()}`,
          )}
        >
          <UserX size={12} /> Revoke User
        </button>
      </div>
      {statusJson && (
        <pre className="gv-code" style={{ maxHeight: 160, overflow: 'auto', fontSize: 11, marginTop: 6 }}>{statusJson}</pre>
      )}
      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
