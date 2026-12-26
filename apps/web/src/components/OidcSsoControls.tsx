import { useEffect, useState } from 'react';
import { KeyRound } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { UserWorkspaceRole } from '@goodvibes/contracts';
import { validateDaemonWsUrl } from '../lib/desktop-bridge.ts';

export interface OidcRevokedUserItem {
  readonly userId: string;
  readonly revokedAt: number;
  readonly epoch: number;
  readonly reason?: string | undefined;
}

export interface OidcStatusSnapshot {
  readonly enabled?: boolean | undefined;
  readonly configured?: boolean | undefined;
  readonly issuerUrl?: string | undefined;
  readonly clientId?: string | undefined;
  readonly hasClientSecret?: boolean | undefined;
  /** Why the stored one isn't used, or that it was removed. */
  readonly secretProblem?: string | undefined;
  readonly redirectUri?: string | undefined;
  readonly defaultRole?: UserWorkspaceRole | undefined;
  readonly roleClaim?: string | undefined;
  readonly roleMapping?: Readonly<Record<string, UserWorkspaceRole>> | undefined;
  readonly workspaceIds?: readonly string[] | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly allowedEmails?: readonly string[] | undefined;
  readonly allowedEmailDomains?: readonly string[] | undefined;
  readonly requireEmailVerified?: boolean | undefined;
  readonly providerName?: string | undefined;
  readonly startPath?: string | undefined;
  readonly revokedUsersCount?: number | undefined;
  readonly revokedUsers?: readonly OidcRevokedUserItem[] | undefined;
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
