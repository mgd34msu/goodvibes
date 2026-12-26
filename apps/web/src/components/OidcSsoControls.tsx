import { useEffect, useState } from 'react';
import { AlertTriangle, KeyRound, RotateCcw, ShieldCheck, UserX } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { validateDaemonWsUrl } from '../lib/desktop-bridge.ts';
import { useReadings } from '../lib/readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';

export interface OidcRevokedUserItem {
  readonly userId: string;
  readonly revokedAt: number;
  readonly epoch: number;
  readonly reason?: string | undefined;
}

export interface OidcStatusSnapshot {
  readonly enabled?: boolean | undefined;
  readonly configured?: boolean | undefined;
  readonly issuer?: string | undefined;
  readonly issuerUrl?: string | undefined;
  readonly clientId?: string | undefined;
  readonly redirectUri?: string | undefined;
  readonly defaultRole?: 'viewer' | 'participant' | 'editor' | 'admin' | undefined;
  readonly roleClaim?: string | undefined;
  readonly roleMapping?: Readonly<Record<string, 'viewer' | 'participant' | 'editor' | 'admin'>> | undefined;
  readonly workspaceIds?: readonly string[] | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly allowedEmails?: readonly string[] | undefined;
  readonly allowedEmailDomains?: readonly string[] | undefined;
  readonly requireEmailVerified?: boolean | undefined;
  readonly openToAllVerifiedAccounts?: boolean | undefined;
  readonly warning?: string | undefined;
  readonly providerName?: string | undefined;
  readonly startPath?: string | undefined;
  readonly revokedUsersCount?: number | undefined;
  readonly revokedUsers?: readonly OidcRevokedUserItem[] | undefined;
}

type OidcRoleValue = 'viewer' | 'participant' | 'editor' | 'admin';

interface OidcForm {
  readonly enabled: boolean;
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly defaultRole: OidcRoleValue;
  readonly roleClaim: string;
  readonly roleMapping: string;
  readonly workspaceIds: string;
  readonly allowedDomains: string;
  readonly allowedEmails: string;
  readonly scopes: string;
  readonly requireEmailVerified: boolean;
}

const NO_OIDC: OidcForm = {
  enabled: true,
  issuer: '',
  clientId: '',
  redirectUri: '',
  defaultRole: 'viewer',
  roleClaim: '',
  roleMapping: '',
  workspaceIds: '',
  allowedDomains: '',
  allowedEmails: '',
  scopes: '',
  requireEmailVerified: true,
};

/** What was typed and is saved now goes; what was typed since then stays. */
const withoutSaved = (saved: OidcForm) => (typed: Partial<OidcForm>): Partial<OidcForm> => {
  const left: { -readonly [Field in keyof OidcForm]?: OidcForm[Field] } = { ...typed };
  for (const field of Object.keys(saved) as Array<keyof OidcForm>) if (left[field] === saved[field]) delete left[field];
  return left;
};

function parseCsvList(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseRoleMappingLines(raw: string): Record<string, OidcRoleValue> | undefined {
  const out: Record<string, OidcRoleValue> = {};
  const validRoles = new Set<OidcRoleValue>(['viewer', 'participant', 'editor', 'admin']);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim() as OidcRoleValue;
    if (key && validRoles.has(val)) {
      out[key] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatRoleMappingLines(mapping?: Readonly<Record<string, OidcRoleValue>>): string {
  if (!mapping) return '';
  return Object.entries(mapping)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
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
  const [stored, setStored] = useState(NO_OIDC);
  /** What was changed here and isn't saved yet: what is stored doesn't go over it. */
  const [typed, setTyped] = useState<Partial<OidcForm>>({});
  const form: OidcForm = { ...stored, ...typed };
  const type = (change: Partial<OidcForm>): void => setTyped((now) => ({ ...now, ...change }));
  const [clientSecret, setClientSecret] = useState('');
  const [confirmOpenToAll, setConfirmOpenToAll] = useState(false);
  const [activeOpenWarning, setActiveOpenWarning] = useState<string | null>(null);
  const [revokeUserId, setRevokeUserId] = useState('');
  const [revokedUsers, setRevokedUsers] = useState<readonly OidcRevokedUserItem[]>([]);
  const [statusJson, setStatusJson] = useState('');

  const hydrateFromStatus = (res: unknown): void => {
    if (!res || typeof res !== 'object' || Array.isArray(res)) return;
    const snap = res as OidcStatusSnapshot;
    const isConfigured = snap.configured === true;
    setStored((before) => ({
      enabled: snap.enabled ?? before.enabled,
      issuer: snap.issuerUrl ?? snap.issuer ?? before.issuer,
      clientId: snap.clientId ?? before.clientId,
      redirectUri: snap.redirectUri ?? before.redirectUri,
      defaultRole: snap.defaultRole ?? before.defaultRole,
      roleClaim: snap.roleClaim ?? before.roleClaim,
      roleMapping: snap.roleMapping || isConfigured ? formatRoleMappingLines(snap.roleMapping) : before.roleMapping,
      workspaceIds: snap.workspaceIds?.join(', ') ?? (isConfigured ? '' : before.workspaceIds),
      allowedDomains: snap.allowedEmailDomains?.join(', ') ?? (isConfigured ? '' : before.allowedDomains),
      allowedEmails: snap.allowedEmails?.join(', ') ?? (isConfigured ? '' : before.allowedEmails),
      scopes: snap.scopes?.join(', ') ?? before.scopes,
      requireEmailVerified: snap.requireEmailVerified ?? before.requireEmailVerified,
    }));
    const snapEmails = Array.isArray(snap.allowedEmails)
      ? snap.allowedEmails.map((s) => s.trim()).filter(Boolean)
      : [];
    const snapDomains = Array.isArray(snap.allowedEmailDomains)
      ? snap.allowedEmailDomains.map((s) => s.trim()).filter(Boolean)
      : [];
    const snapOpenToAll =
      snap.openToAllVerifiedAccounts === true
      || (snap.configured === true && snap.enabled === true && snapEmails.length === 0 && snapDomains.length === 0);
    if (snapOpenToAll) {
      const roleLabel = snap.defaultRole ?? 'viewer';
      setActiveOpenWarning(
        typeof snap.warning === 'string' && snap.warning.trim().length > 0
          ? snap.warning.trim()
          : `OIDC SSO is currently enabled with no email or domain allowlist: any verified account at this identity provider can sign in with defaultRole "${roleLabel}".`,
      );
    } else if (snap.configured !== undefined || snap.enabled !== undefined || snap.openToAllVerifiedAccounts === false) {
      setActiveOpenWarning(null);
    }
    if (Array.isArray(snap.revokedUsers)) {
      const parsedRevoked: OidcRevokedUserItem[] = [];
      for (const item of snap.revokedUsers) {
        if (!item || typeof item !== 'object') continue;
        if (typeof item.userId !== 'string' || !item.userId.trim()) continue;
        parsedRevoked.push({
          userId: item.userId,
          revokedAt: typeof item.revokedAt === 'number' && Number.isFinite(item.revokedAt) ? item.revokedAt : 0,
          epoch: typeof item.epoch === 'number' && Number.isFinite(item.epoch) ? item.epoch : 1,
          ...(typeof item.reason === 'string' && item.reason.trim() ? { reason: item.reason } : {}),
        });
      }
      setRevokedUsers(parsedRevoked);
    }
  };

  const { readings, read } = useReadings(client);
  const readStatus = (): Promise<void> => read<OidcStatusSnapshot>('status', 'auth.oidc.status', {}, hydrateFromStatus);
  const hostGuard = useHostEpoch(client, undefined, () => {
    setBusy(false);
    setStored(NO_OIDC);
    setTyped({});
    setClientSecret('');
    setConfirmOpenToAll(false);
    setActiveOpenWarning(null);
    setRevokeUserId('');
    setRevokedUsers([]);
    setStatusJson('');
  });

  useEffect(() => {
    if (client && connected) void readStatus();
  }, [client, connected]);

  const disabled = !client || !connected || busy;
  const draftAllowedDomains = parseCsvList(form.allowedDomains);
  const draftAllowedEmails = parseCsvList(form.allowedEmails);
  const isDraftOpenToAll = form.enabled && draftAllowedDomains.length === 0 && draftAllowedEmails.length === 0;

  const run = async (
    fn: () => Promise<unknown>,
    okMsg?: string,
    opts?: { readonly hydrate?: boolean; readonly refreshStatus?: boolean; readonly onDone?: () => void },
  ): Promise<void> => {
    if (!client || !connected || busy) return;
    const req = hostGuard.capture();
    setBusy(true);
    try {
      const res = await fn();
      if (!hostGuard.isCurrent(req)) return;
      if (opts?.hydrate) hydrateFromStatus(res);
      opts?.onDone?.();
      if (opts?.refreshStatus) await readStatus();
      if (!hostGuard.isCurrent(req)) return;
      setStatusJson(firstChars(JSON.stringify(res, null, 2), 3000));
      let warning: string | undefined;
      if (res && typeof res === 'object' && !Array.isArray(res) && 'warning' in res) {
        const rawWarning = (res as { readonly warning?: unknown }).warning;
        if (typeof rawWarning === 'string' && rawWarning.trim().length > 0) {
          warning = rawWarning;
        }
      }
      if (warning) {
        onNotify?.(warning, 'info');
      } else if (okMsg) {
        onNotify?.(okMsg, 'success');
      }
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
          onClick={() => void run(() => client!.call('auth.oidc.status', {}), undefined, { hydrate: true })}
        >
          Check Status
        </button>
      </div>
      {readings['status']?.problem !== undefined && <ReadingLine reading={readings['status']} what="What is stored for this" />}
      <div className="gv-row-wrap" style={{ gap: 6 }}>
        <label className="gv-row" style={{ gap: 4, fontSize: 12 }}>
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => {
              type({ enabled: e.target.checked });
              if (!e.target.checked) setConfirmOpenToAll(false);
            }}
          />
          Enable OIDC SSO
        </label>
        <input
          className="gv-input"
          style={{ flex: 1 }}
          placeholder="Issuer URL (https://idp.example.com)"
          value={form.issuer}
          onChange={(e) => type({ issuer: e.target.value })}
        />
        <input
          className="gv-input"
          style={{ flex: 1 }}
          placeholder="Client ID"
          value={form.clientId}
          onChange={(e) => type({ clientId: e.target.value })}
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
          value={form.redirectUri}
          onChange={(e) => type({ redirectUri: e.target.value })}
        />
      </div>
      <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
        <label className="gv-row" style={{ gap: 4, fontSize: 12 }}>
          Default Role
          <select
            aria-label="OIDC default role"
            className="gv-select"
            value={form.defaultRole}
            onChange={(e) => type({ defaultRole: e.target.value as OidcRoleValue })}
          >
            <option value="viewer">viewer</option>
            <option value="participant">participant</option>
            <option value="editor">editor</option>
            <option value="admin">admin</option>
          </select>
        </label>
        <input
          className="gv-input"
          style={{ flex: 1 }}
          aria-label="OIDC role claim"
          placeholder="Role claim (e.g. groups or roles)"
          value={form.roleClaim}
          onChange={(e) => type({ roleClaim: e.target.value })}
        />
        <input
          className="gv-input"
          style={{ flex: 1 }}
          aria-label="Allowed workspace IDs"
          placeholder="Workspace IDs allowlist (comma-separated, blank = all)"
          value={form.workspaceIds}
          onChange={(e) => type({ workspaceIds: e.target.value })}
        />
      </div>
      <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
        <input
          className="gv-input"
          style={{ flex: 1 }}
          aria-label="Allowed email domains"
          placeholder="Allowed email domains (e.g. company.com, eng.example.org)"
          value={form.allowedDomains}
          onChange={(e) => {
            type({ allowedDomains: e.target.value });
            if (parseCsvList(e.target.value).length > 0) setConfirmOpenToAll(false);
          }}
        />
        <input
          className="gv-input"
          style={{ flex: 1 }}
          aria-label="Allowed emails"
          placeholder="Allowed emails (comma-separated, optional)"
          value={form.allowedEmails}
          onChange={(e) => {
            type({ allowedEmails: e.target.value });
            if (parseCsvList(e.target.value).length > 0) setConfirmOpenToAll(false);
          }}
        />
      </div>
      <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
        <textarea
          className="gv-input gv-mono"
          rows={2}
          style={{ flex: 1 }}
          aria-label="OIDC role mapping"
          placeholder="Role mapping (one per line: group=role, e.g. engineering=editor)"
          value={form.roleMapping}
          onChange={(e) => type({ roleMapping: e.target.value })}
        />
        <input
          className="gv-input"
          style={{ flex: 1 }}
          aria-label="OIDC scopes"
          placeholder="Scopes (comma-separated, default: openid, profile, email)"
          value={form.scopes}
          onChange={(e) => type({ scopes: e.target.value })}
        />
      </div>
      <div className="gv-muted" style={{ fontSize: 11, marginTop: 4 }} data-testid="oidc-allowlist-signout-note">
        Changing email/domain allowlists or OIDC provider settings signs out existing OIDC sessions.
      </div>
      {(isDraftOpenToAll || activeOpenWarning) && (
        <div
          className="gv-banner-warn"
          style={{ marginTop: 6, fontSize: 12 }}
          data-testid="oidc-open-allowlist-warning"
        >
          <div>
            <AlertTriangle size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            <strong>Unrestricted OIDC Allowlist Warning:</strong>{' '}
            {activeOpenWarning && isDraftOpenToAll
              ? activeOpenWarning
              : isDraftOpenToAll
                ? `Both allowed email domains and allowed emails are blank. Any verified account at this identity provider will be able to sign in with defaultRole "${form.defaultRole}".`
                : activeOpenWarning}
          </div>
          {isDraftOpenToAll && (
            <label className="gv-row" style={{ gap: 6, fontSize: 12, marginTop: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                data-testid="oidc-confirm-open-allowlist"
                checked={confirmOpenToAll}
                onChange={(e) => setConfirmOpenToAll(e.target.checked)}
              />
              Allow any verified account from this identity provider
            </label>
          )}
        </div>
      )}
      <div className="gv-row-between" style={{ gap: 6, marginTop: 6 }}>
        <label className="gv-row" style={{ gap: 4, fontSize: 12 }}>
          <input
            type="checkbox"
            checked={form.requireEmailVerified}
            onChange={(e) => type({ requireEmailVerified: e.target.checked })}
          />
          Require verified email claim
        </label>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={
            disabled
            || !form.issuer.trim()
            || !form.clientId.trim()
            || !form.redirectUri.trim()
            || (isDraftOpenToAll && !confirmOpenToAll)
          }
          onClick={() => {
            const secretToSend = clientSecret.trim();
            const parsedWorkspaceIds = parseCsvList(form.workspaceIds);
            const parsedDomains = parseCsvList(form.allowedDomains);
            const parsedEmails = parseCsvList(form.allowedEmails);
            const parsedScopes = parseCsvList(form.scopes);
            const parsedRoleMapping = parseRoleMappingLines(form.roleMapping);
            const emptied = emptiedSince();
            void run(
              () => callWithStepUp('auth.oidc.configure', {
                enabled: form.enabled,
                issuerUrl: form.issuer.trim(),
                clientId: form.clientId.trim(),
                redirectUri: form.redirectUri.trim(),
                defaultRole: form.defaultRole,
                requireEmailVerified: form.requireEmailVerified,
                ...(secretToSend ? { clientSecret: secretToSend } : {}),
                ...(form.roleClaim.trim() ? { roleClaim: form.roleClaim.trim() } : {}),
                ...(parsedRoleMapping ? { roleMapping: parsedRoleMapping } : {}),
                ...(parsedWorkspaceIds.length > 0 ? { workspaceIds: parsedWorkspaceIds } : {}),
                allowedEmailDomains: parsedDomains,
                allowedEmails: parsedEmails,
                ...(parsedScopes.length > 0 ? { scopes: parsedScopes } : {}),
              }),
              'Saved OIDC SSO configuration',
              {
                hydrate: true,
                onDone: () => {
                  setTyped(withoutSaved(form));
                  setClientSecret(emptied(clientSecret));
                },
              },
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
          onClick={() => {
            const targetUserId = revokeUserId.trim();
            if (!targetUserId) return;
            const emptied = emptiedSince();
            void run(
              () => callWithStepUp('auth.oidc.revokeUser', { userId: targetUserId }),
              `Revoked OIDC user ${targetUserId}`,
              { refreshStatus: true, onDone: () => setRevokeUserId(emptied(revokeUserId)) },
            );
          }}
        >
          <UserX size={12} /> Revoke User
        </button>
      </div>
      {revokedUsers.length > 0 && (
        <div style={{ marginTop: 8 }} data-testid="oidc-revoked-users-list">
          <div className="gv-muted" style={{ fontSize: 11, marginBottom: 4 }}>
            Revoked OIDC Users ({revokedUsers.length})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {revokedUsers.map((entry) => (
              <div
                key={entry.userId}
                className="gv-row-between"
                style={{
                  gap: 8,
                  padding: '4px 6px',
                  border: '1px solid var(--gv-border)',
                  borderRadius: 4,
                  fontSize: 12,
                }}
                data-testid={`oidc-revoked-user-${entry.userId}`}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <span className="gv-mono">{entry.userId}</span>
                  {entry.reason && (
                    <span className="gv-muted" style={{ marginLeft: 6 }}>
                      ({entry.reason})
                    </span>
                  )}
                  {entry.revokedAt > 0 && (
                    <span className="gv-muted" style={{ marginLeft: 6, fontSize: 11 }}>
                      revoked {new Date(entry.revokedAt).toLocaleString()}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="gv-btn"
                  disabled={disabled}
                  data-testid={`oidc-unrevoke-btn-${entry.userId}`}
                  onClick={() => void run(
                    () => callWithStepUp('auth.oidc.unrevokeUser', { userId: entry.userId }),
                    `Restored OIDC user ${entry.userId}`,
                    { refreshStatus: true },
                  )}
                >
                  <RotateCcw size={12} /> Restore
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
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
