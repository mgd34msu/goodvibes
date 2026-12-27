/** Signing in to GoodVibes in a browser with an account of an identity provider (OpenID Connect). */
import { useEffect, useState, type FormEvent } from 'react';
import { ShieldCheck } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { UserWorkspaceRole } from '@goodvibes/contracts';
import { isLoopbackHostName, parseSafeDaemonUrl } from '../lib/desktop-bridge.ts';
import { usePlaceState } from '../lib/page-place.ts';
import { isRead, useReadings } from '../lib/readings.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { Fold } from './Fold.tsx';
import { AS_TYPED, Field, WARNING } from './FormField.tsx';
import { ListEnd } from './ListEnd.tsx';
import type { OidcStatusSnapshot } from './OidcSsoControls.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SecretInput } from './SecretInput.tsx';

const ROLES: ReadonlyArray<readonly [UserWorkspaceRole, string]> = [
  ['viewer', 'read'],
  ['participant', 'read, and write in chats'],
  ['editor', 'read, write, and start and change chats'],
  ['admin', 'everything'],
];

interface OidcForm {
  readonly enabled: boolean;
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly defaultRole: UserWorkspaceRole;
  readonly roleClaim: string;
  readonly roleMapping: string;
  readonly projectIds: string;
  readonly allowedDomains: string;
  readonly allowedEmails: string;
  readonly scopes: string;
  readonly requireEmailVerified: boolean;
}

const NOTHING_STORED: OidcForm = {
  enabled: true,
  issuer: '',
  clientId: '',
  redirectUri: '',
  defaultRole: 'viewer',
  roleClaim: '',
  roleMapping: '',
  projectIds: '',
  allowedDomains: '',
  allowedEmails: '',
  scopes: '',
  requireEmailVerified: true,
};

const SMALL = { fontSize: 12 } as const;

const inOneLine = (items: readonly string[] | undefined): string => items?.join(', ') ?? '';

const listOf = (text: string): readonly string[] => text.split(/[,\n]/).map((item) => item.trim()).filter(Boolean);

const formOf = (status: OidcStatusSnapshot): OidcForm => (status.configured
  ? {
    enabled: status.enabled !== false,
    issuer: status.issuerUrl ?? '',
    clientId: status.clientId ?? '',
    redirectUri: status.redirectUri ?? '',
    defaultRole: status.defaultRole ?? 'viewer',
    roleClaim: status.roleClaim ?? '',
    roleMapping: Object.entries(status.roleMapping ?? {}).map(([group, role]) => `${group}=${role}`).join('\n'),
    projectIds: inOneLine(status.workspaceIds),
    allowedDomains: inOneLine(status.allowedEmailDomains),
    allowedEmails: inOneLine(status.allowedEmails),
    scopes: inOneLine(status.scopes),
    requireEmailVerified: status.requireEmailVerified !== false,
  }
  : NOTHING_STORED);

/** Without https://, which is fine between two programs of the same computer. */
const isPlainHere = (address: string): boolean => {
  const url = parseSafeDaemonUrl(address);
  return url?.protocol === 'http:' && isLoopbackHostName(url.hostname);
};

/** What was typed and is saved now goes; what was typed since then stays. */
const withoutSaved = (saved: OidcForm) => (typed: Partial<OidcForm>): Partial<OidcForm> => {
  const left: { -readonly [Field in keyof OidcForm]?: OidcForm[Field] } = { ...typed };
  for (const field of Object.keys(saved) as Array<keyof OidcForm>) if (left[field] === saved[field]) delete left[field];
  return left;
};

/** One group and what it may do per line; `wrong` is a line that says neither. */
function roleMappingOf(text: string): { readonly mapping: Readonly<Record<string, UserWorkspaceRole>>; readonly wrong?: string | undefined } {
  const pairs: Array<readonly [string, UserWorkspaceRole]> = [];
  for (const line of text.split('\n').map((typed) => typed.trim()).filter(Boolean)) {
    const [, group = '', name = ''] = /^(.+)=([^=]*)$/.exec(line) ?? [];
    const role = ROLES.find(([known]) => known === name.trim())?.[0];
    if (!group.trim() || !role) return { mapping: {}, wrong: line };
    pairs.push([group.trim(), role]);
  }
  return { mapping: Object.fromEntries(pairs) };
}

export function OidcAdminPanel({ client, connected, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly onNotify: Notify;
}) {
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [status, setStatus] = useState<OidcStatusSnapshot>();
  /** What was changed here and isn't saved yet: what is stored doesn't go over it. */
  const [typed, setTyped] = usePlaceState<Partial<OidcForm>>('typed.oidc', {});
  const [clientSecret, setClientSecret] = useState('');
  /** What the last save did to the secret of another address. */
  const [removal, setRemoval] = useState<string>();
  const [isForAll, setForAll] = usePlaceState('typed.oidc.isForAll', false);
  const [account, setAccount] = useState('');
  /** How many of the blocked accounts are drawn. */
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setStatus(undefined);
    setTyped({});
    setClientSecret('');
    setRemoval(undefined);
    setForAll(false);
    setAccount('');
  });
  const isOff = isBusy || !connected;
  const load = (): Promise<void> => read('status', 'auth.oidc.status', {}, setStatus);
  useEffect(() => {
    if (connected) void load();
  }, [client, connected]);

  const form: OidcForm = { ...(status ? formOf(status) : NOTHING_STORED), ...typed };
  const type = (change: Partial<OidcForm>): void => setTyped((now) => ({ ...now, ...change }));
  const text = (key: 'issuer' | 'clientId' | 'redirectUri' | 'roleClaim' | 'projectIds' | 'allowedDomains' | 'allowedEmails' | 'scopes', placeholder?: string) => (
    <input {...AS_TYPED} className="gv-input" placeholder={placeholder} value={form[key]} onChange={(event) => type({ [key]: event.target.value })} />
  );
  const letsAllIn = form.enabled && listOf(form.allowedDomains).length === 0 && listOf(form.allowedEmails).length === 0;
  const { mapping, wrong } = roleMappingOf(form.roleMapping);
  const isReady = Boolean(form.issuer.trim() && form.clientId.trim() && form.redirectUri.trim()) && wrong === undefined && (!letsAllIn || isForAll);

  const save = (event: FormEvent): void => {
    event.preventDefault();
    const secret = clientSecret;
    const emptied = emptiedSince();
    void act(async () => {
      const projectIds = listOf(form.projectIds);
      const scopes = listOf(form.scopes);
      const { secretProblem } = await callWithStepUp<Pick<OidcStatusSnapshot, 'secretProblem'>>('auth.oidc.configure', {
        enabled: form.enabled,
        issuerUrl: form.issuer.trim(),
        clientId: form.clientId.trim(),
        redirectUri: form.redirectUri.trim(),
        defaultRole: form.defaultRole,
        requireEmailVerified: form.requireEmailVerified,
        allowedEmailDomains: listOf(form.allowedDomains),
        allowedEmails: listOf(form.allowedEmails),
        ...(secret.trim() ? { clientSecret: secret.trim() } : {}),
        ...(form.roleClaim.trim() ? { roleClaim: form.roleClaim.trim() } : {}),
        ...(Object.keys(mapping).length > 0 ? { roleMapping: mapping } : {}),
        ...(projectIds.length > 0 ? { workspaceIds: projectIds } : {}),
        ...(scopes.length > 0 ? { scopes } : {}),
        ...([form.issuer, form.redirectUri].some(isPlainHere) ? { allowInsecureLoopback: true } : {}),
      });
      setRemoval(secretProblem);
      await load();
      if (secretProblem) return `Saved. ${secretProblem}`;
      return form.enabled ? 'Saved. You can sign in with your provider now.' : 'Saved. Signing in this way is switched off.';
    }).then((isSaved) => {
      if (!isSaved) return;
      setTyped(withoutSaved(form));
      setClientSecret(emptied(secret));
    });
  };
  const block = (): void => {
    const userId = account.trim();
    const emptied = emptiedSince();
    void act(async () => {
      await callWithStepUp('auth.oidc.revokeUser', { userId });
      setAccount(emptied(account));
      await load();
      return `${userId} is blocked, and its sessions are ended.`;
    });
  };
  const unblock = (userId: string): Promise<boolean> => act(async () => {
    const { clusterRevoked } = await callWithStepUp<{ readonly clusterRevoked?: boolean }>('auth.oidc.unrevokeUser', { userId });
    await load();
    return clusterRevoked ? `${userId} is no longer blocked here, but your group of computers still blocks it.` : `${userId} can sign in again.`;
  });

  const problem = status?.secretProblem ?? removal;
  const blocked = status?.revokedUsers ?? [];
  return (
    <div className="gv-dest-stack" data-testid="oidc-admin-panel">
      <form className="gv-card gv-dest-stack" style={{ gap: 10 }} onSubmit={save}>
        <div className="gv-row-between">
          <strong className="gv-row"><ShieldCheck size={14} /> Sign in with an identity provider</strong>
          <Switch label="Sign in with an identity provider" isOn={form.enabled} disabled={isOff} onChange={(enabled) => type({ enabled })} />
        </div>
        <div className="gv-muted" style={SMALL}>
          For your own OpenID Connect provider, such as Keycloak or Authentik. GoodVibes then opens in a browser with the account you have there.
        </div>
        <ReadingLine reading={readings['status']} what="What is stored for this" onLoad={() => void load()} />
        {isRead(readings['status']) && !status?.configured && <div className="gv-muted" style={SMALL}>Nothing is set up yet.</div>}
        <Field label="Address of the provider">{text('issuer', 'https://id.example.com')}</Field>
        <Field label="Client ID">{text('clientId')}</Field>
        <Field label="Client secret" help="Only if the provider gave you one.">
          <SecretInput
            {...AS_TYPED}
            className="gv-input gv-mono"
            autoComplete="new-password"
            placeholder={status?.hasClientSecret ? 'Stored' : ''}
            value={clientSecret}
            onText={setClientSecret}
          />
        </Field>
        {problem && <div role="alert" style={WARNING}>{problem}</div>}
        <Field label="Where the provider sends you back to" help="The address of GoodVibes with /api/auth/oidc/callback at its end. The same has to be entered at the provider.">
          {text('redirectUri', 'https://goodvibes.example.com/…')}
        </Field>
        <Field label="Email domains that can sign in" help="Several with a comma between them.">{text('allowedDomains', 'example.com')}</Field>
        <Field label="Email addresses that can sign in" help="Several with a comma between them.">{text('allowedEmails', 'me@example.com')}</Field>
        {letsAllIn && (
          <div className="gv-banner-warn" style={SMALL} data-testid="oidc-open-allowlist-warning">
            <div>No domain and no address is given, so every account of this provider can sign in.</div>
            <label className="gv-check-label" style={{ marginTop: 6 }}>
              <input type="checkbox" data-testid="oidc-confirm-open-allowlist" checked={isForAll} onChange={(event) => setForAll(event.target.checked)} />
              Let every account of this provider sign in
            </label>
          </div>
        )}
        <label className="gv-check-label">
          <input type="checkbox" checked={form.requireEmailVerified} onChange={(event) => type({ requireEmailVerified: event.target.checked })} />
          Only when the provider has checked the email address
        </label>
        <Field label="What such a sign-in can do">
          <select className="gv-select" value={form.defaultRole} onChange={(event) => type({ defaultRole: event.target.value as UserWorkspaceRole })}>
            {ROLES.map(([role, can]) => <option key={role} value={role}>{role}: {can}</option>)}
          </select>
        </Field>
        <Fold name="oidc.more" title="By group, and more">
          <div className="gv-dest-stack" style={{ gap: 10, marginTop: 8 }}>
            <Field label="Field in which the provider sends your groups">{text('roleClaim', 'groups')}</Field>
            <Field label="What each group can do" help={`One per line, as engineering=editor. There is ${ROLES.map(([role]) => role).join(', ')}.`}>
              <textarea
                {...AS_TYPED}
                className="gv-input gv-mono"
                rows={3}
                value={form.roleMapping}
                onChange={(event) => type({ roleMapping: event.target.value })}
              />
            </Field>
            {wrong !== undefined && <div role="alert" style={WARNING}>&quot;{wrong}&quot; can&apos;t be used. Write a group, = and one of {ROLES.map(([role]) => role).join(', ')}.</div>}
            <Field label="Only these projects" help="Their IDs with a comma between them. Empty means all.">{text('projectIds')}</Field>
            <Field label="Scopes to ask the provider for" help="Empty means openid, profile and email.">{text('scopes', 'openid, profile, email')}</Field>
          </div>
        </Fold>
        <div className="gv-row-wrap">
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !isReady}>{isBusy ? 'Saving…' : 'Save'}</button>
          {status?.configured && <span className="gv-muted" style={SMALL}>A change here ends the sessions that were opened this way.</span>}
        </div>
      </form>
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong>Blocked accounts{status?.revokedUsersCount ? ` (${status.revokedUsersCount})` : ''}</strong>
        {blocked.length > 0 && (
          <div className="gv-long-list" style={{ maxHeight: 260, gap: 6 }} data-testid="oidc-revoked-users-list">
            {blocked.slice(0, drawn).map(({ userId, reason, revokedAt }) => (
              <div key={userId} className="gv-row-between" data-row={userId} style={SMALL} data-testid={`oidc-revoked-user-${userId}`}>
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  <span className="gv-mono">{userId}</span>
                  <span className="gv-muted"> since {new Date(revokedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}{reason ? `, ${reason}` : ''}</span>
                </span>
                <button type="button" className="gv-btn" disabled={isOff} data-testid={`oidc-unrevoke-btn-${userId}`} onClick={() => void unblock(userId)}>Unblock</button>
              </div>
            ))}
            <ListEnd shown={drawn} hasMore={drawn < blocked.length} onMore={() => setDrawn((now) => now + LIST_PAGE_ROWS)} />
          </div>
        )}
        <Field label="ID of an account to block" help='The one the provider gives it, called "sub" there.'>
          <span className="gv-row">
            <input {...AS_TYPED} className="gv-input gv-mono" style={{ flex: 1, minWidth: 0 }} value={account} onChange={(event) => setAccount(event.target.value)} />
            <button type="button" className="gv-btn gv-btn-danger" disabled={isOff || !account.trim()} onClick={block}>Block it</button>
          </span>
        </Field>
      </div>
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
