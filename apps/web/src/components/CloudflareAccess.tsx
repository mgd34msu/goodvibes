/** Which names Cloudflare asks for a sign-in at, and who gets in there. */
import { useState, type FormEvent } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { POLICY_DECISIONS, emailsOf, policyLine, type AccessPolicy, type CloudflarePart, type PolicyDecision } from '../lib/cloudflare.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { CloudflareList, useCloudflareRead } from './CloudflareList.tsx';
import { Collapsible } from './Collapsible.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { SecretInput } from './SecretInput.tsx';

interface AccessApp {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
}

type InAccount = CloudflarePart & { readonly accountId: string };

const NO_APP = { name: '', domain: '' };

export function CloudflareAccess(part: InAccount) {
  const { call, act, isOff, accountId } = part;
  const list = useCloudflareRead<AccessApp>(part, 'cloudflare.access.apps.list', { accountId }, ({ apps }: { readonly apps: readonly AccessApp[] }) => apps);
  const [open, setOpen] = usePlaceState<string | undefined>('cloudflare.app', undefined);
  const [typed, setTyped] = usePlaceState<{ readonly appId?: string; readonly name: string; readonly domain: string }>('typed.cloudflare.app', NO_APP);
  const [leaving, setLeaving] = useState<AccessApp>();
  const { appId } = typed;
  const name = typed.name.trim();
  const domain = typed.domain.trim();
  // Some stand at no name at all.
  const isMoved = !appId || domain !== (list.items.find(({ id }) => id === appId)?.domain ?? '');

  const save = (event: FormEvent): void => {
    event.preventDefault();
    void act(async () => {
      if (appId) {
        await call('cloudflare.access.apps.update', { accountId, appId, name, ...(isMoved ? { domain } : {}) });
        return `Saved ${name}.`;
      }
      const { app } = await call('cloudflare.access.apps.create', { accountId, name, domain, type: 'self_hosted' }) as { readonly app: AccessApp };
      setOpen(app.id);
      return `Cloudflare asks for a sign-in at ${app.domain} now. Nobody gets in until you say who.`;
    }).then((isDone) => {
      if (!isDone) return;
      setTyped((now) => (now === typed ? NO_APP : now));
      list.load({ isChanged: true });
    });
  };
  const remove = (app: AccessApp): void => {
    setLeaving(undefined);
    void act(async () => {
      await call('cloudflare.access.apps.delete', { accountId, appId: app.id });
      return `Cloudflare no longer asks for a sign-in at ${app.domain}.`;
    }).then((isDone) => {
      if (!isDone) return;
      setTyped((now) => (now.appId === app.id ? NO_APP : now));
      list.load({ isChanged: true });
    });
  };

  return (
    <>
      <CloudflareList list={list} what="The protected names" none="Cloudflare asks for a sign-in nowhere in this account." textOf={(app) => `${app.name} ${app.domain}`}>
        {(app) => (
          <div className="gv-dest-stack" style={{ gap: 6 }}>
            <div className="gv-row-between">
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>{app.name}</strong> <span className="gv-muted">{app.domain}</span></span>
              <span className="gv-row">
                <button type="button" className="gv-btn" aria-expanded={open === app.id} aria-label={`Who gets in at ${app.name}`} onClick={() => setOpen(open === app.id ? undefined : app.id)}>
                  Who gets in
                </button>
                <button type="button" className="gv-icon-btn" aria-label={`Change ${app.name}`} title="Change" onClick={() => setTyped({ appId: app.id, name: app.name, domain: app.domain })}>
                  <Pencil size={13} />
                </button>
                <button type="button" className="gv-icon-btn" aria-label={`Delete ${app.name}`} title="Delete" disabled={isOff} onClick={() => setLeaving(app)}>
                  <Trash2 size={13} />
                </button>
              </span>
            </div>
            {open === app.id && <Policies {...part} app={app} />}
          </div>
        )}
      </CloudflareList>
      <form className="gv-dest-stack" style={{ gap: 6 }} onSubmit={save}>
        <strong>{appId ? 'Change it' : 'Protect a name'}</strong>
        <Field label="What it is called">
          <input {...AS_TYPED} className="gv-input" value={typed.name} onChange={(event) => setTyped({ ...typed, name: event.target.value })} />
        </Field>
        <Field label="Name on the internet" help="Also with a path, such as app.example.com/admin, or with a * for all names that fit.">
          <input {...AS_TYPED} className="gv-input" placeholder="app.example.com" value={typed.domain} onChange={(event) => setTyped({ ...typed, domain: event.target.value })} />
        </Field>
        <div className="gv-row-wrap">
          <button type="submit" className="gv-btn" disabled={isOff || !name || (isMoved && !domain)}>{appId ? 'Save' : 'Protect it'}</button>
          {appId && <button type="button" className="gv-btn" onClick={() => setTyped(NO_APP)}>Cancel</button>}
        </div>
      </form>
      <CheckSignIn call={call} act={act} isOff={isOff} />
      <ConfirmDialog
        open={leaving !== undefined}
        title="Stop asking for a sign-in here?"
        message={`Everybody who knows ${leaving?.domain ?? ''} can open it then, unless something else protects it.`}
        confirmLabel="Delete"
        danger
        onConfirm={() => leaving && remove(leaving)}
        onCancel={() => setLeaving(undefined)}
      />
    </>
  );
}

interface TypedPolicy {
  readonly policy?: AccessPolicy;
  readonly name: string;
  readonly decision: PolicyDecision;
  readonly emails: string;
}

const NO_POLICY: TypedPolicy = { name: '', decision: 'allow', emails: '' };

const split = (emails: string): readonly string[] => emails.split(/[,\s]+/).filter(Boolean);

function Policies({ client, call, act, isOff, changes, accountId, app }: InAccount & { readonly app: AccessApp }) {
  const place = { accountId, appId: app.id };
  const list = useCloudflareRead<AccessPolicy>({ client, changes }, 'cloudflare.access.policies.list', place, ({ policies }: { readonly policies: readonly AccessPolicy[] }) => policies);
  const [typed, setTyped] = usePlaceState(`typed.cloudflare.policy ${app.id}`, NO_POLICY);
  const [leaving, setLeaving] = useState<AccessPolicy>();
  const { policy: changed } = typed;
  const name = typed.name.trim();
  const emails = split(typed.emails);
  const areEmailsChanged = !changed || typed.emails !== emailsOf(changed).join(', ');

  const save = (event: FormEvent): void => {
    event.preventDefault();
    void act(async () => {
      if (changed) {
        await call('cloudflare.access.policies.update', {
          ...place,
          policyId: changed.id,
          policy: { name, ...(typed.decision === changed.decision ? {} : { decision: typed.decision }), ...(areEmailsChanged ? { allowedEmails: emails } : {}) },
        });
      } else {
        await call('cloudflare.access.policies.create', { ...place, policy: { name, decision: typed.decision, include: emails.map((email) => ({ email: { email } })) } });
      }
      return `Saved. It applies to ${app.domain} from now on.`;
    }).then((isDone) => {
      if (!isDone) return;
      setTyped((now) => (now === typed ? NO_POLICY : now));
      list.load({ isChanged: true });
    });
  };
  const remove = (policy: AccessPolicy): void => {
    setLeaving(undefined);
    void act(async () => {
      const { usedByOtherApps } = await call('cloudflare.access.policies.delete', { ...place, policyId: policy.id }) as { readonly usedByOtherApps?: number };
      return usedByOtherApps ? `${policy.name} no longer applies here. Elsewhere it is still in use.` : `Deleted ${policy.name}.`;
    }).then((isDone) => {
      if (!isDone) return;
      setTyped((now) => (now.policy?.id === policy.id ? NO_POLICY : now));
      list.load({ isChanged: true });
    });
  };

  return (
    <div className="gv-dest-stack" style={{ gap: 6, paddingLeft: 12 }}>
      <CloudflareList list={list} what="The rules" none="Nobody gets in yet." textOf={(policy) => `${policy.name} ${policyLine(policy)}`}>
        {(policy) => (
          <div className="gv-row-between" style={{ fontSize: 12 }}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>{policy.name}</strong> <span className="gv-muted">{policyLine(policy)}</span></span>
            <span className="gv-row">
              {policy.decision !== 'non_identity' && (
                <button
                  type="button"
                  className="gv-icon-btn"
                  aria-label={`Change ${policy.name}`}
                  title="Change"
                  onClick={() => policy.decision !== 'non_identity' && setTyped({ policy, name: policy.name, decision: policy.decision, emails: emailsOf(policy).join(', ') })}
                >
                  <Pencil size={13} />
                </button>
              )}
              <button type="button" className="gv-icon-btn" aria-label={`Delete ${policy.name}`} title="Delete" disabled={isOff} onClick={() => setLeaving(policy)}>
                <Trash2 size={13} />
              </button>
            </span>
          </div>
        )}
      </CloudflareList>
      <form className="gv-dest-stack" style={{ gap: 6 }} onSubmit={save}>
        <Field label="Name of the rule">
          <input className="gv-input" value={typed.name} onChange={(event) => setTyped({ ...typed, name: event.target.value })} />
        </Field>
        <Field label="What it does">
          <select
            className="gv-select"
            value={typed.decision}
            onChange={(event) => {
              const decision = POLICY_DECISIONS.find(([known]) => known === event.target.value)?.[0];
              if (decision) setTyped({ ...typed, decision });
            }}
          >
            {POLICY_DECISIONS.map(([decision, label]) => <option key={decision} value={decision}>{label}</option>)}
          </select>
        </Field>
        <Field label="Email addresses, with a comma between them">
          <input {...AS_TYPED} className="gv-input" placeholder="me@example.com" value={typed.emails} onChange={(event) => setTyped({ ...typed, emails: event.target.value })} />
        </Field>
        <div className="gv-row-wrap">
          <button type="submit" className="gv-btn" disabled={isOff || !name || (areEmailsChanged && emails.length === 0)}>{changed ? 'Save' : 'Add the rule'}</button>
          {changed && <button type="button" className="gv-btn" onClick={() => setTyped(NO_POLICY)}>Cancel</button>}
        </div>
      </form>
      <ConfirmDialog
        open={leaving !== undefined}
        title="Delete this rule?"
        message={`"${leaving?.name ?? ''}" no longer applies at ${app.domain}.`}
        confirmLabel="Delete"
        danger
        onConfirm={() => leaving && remove(leaving)}
        onCancel={() => setLeaving(undefined)}
      />
    </div>
  );
}

const NO_SIGN_IN = { jwt: '', teamDomain: '', expectedAud: '' };

/** For somebody who looks into why Cloudflare or GoodVibes refuses a sign-in. */
function CheckSignIn({ call, act, isOff }: Pick<CloudflarePart, 'call' | 'act' | 'isOff'>) {
  const [typed, setTyped] = useState(NO_SIGN_IN);
  const check = (event: FormEvent): void => {
    event.preventDefault();
    void act(async () => {
      const [jwt, teamDomain, expectedAud] = [typed.jwt.trim(), typed.teamDomain.trim(), typed.expectedAud.trim()];
      const { identity } = await call('cloudflare.access.jwt.verify', {
        jwt, ...(teamDomain ? { teamDomain } : {}), ...(expectedAud ? { expectedAud } : {}),
      }) as { readonly identity: { readonly email?: string; readonly commonName?: string; readonly sub: string; readonly exp: number } };
      return `This sign-in is real. It belongs to ${identity.email ?? identity.commonName ?? identity.sub} and is good until ${new Date(identity.exp * 1_000).toLocaleString()}.`;
    }).then((isDone) => {
      if (isDone) setTyped((now) => (now === typed ? NO_SIGN_IN : now));
    });
  };
  return (
    <Collapsible name="cloudflare.check" title="Check a sign-in">
      <form className="gv-dest-stack" style={{ gap: 8, marginTop: 8 }} onSubmit={check}>
        <Field label="What Cloudflare sent" help="The text of the header Cf-Access-Jwt-Assertion.">
          <SecretInput {...AS_TYPED} className="gv-input gv-mono" autoComplete="new-password" value={typed.jwt} onText={(jwt) => setTyped({ ...typed, jwt })} />
        </Field>
        <Field label="Team at Cloudflare" help="Left empty, the one GoodVibes is set up with.">
          <input {...AS_TYPED} className="gv-input" placeholder="team.cloudflareaccess.com" value={typed.teamDomain} onChange={(event) => setTyped({ ...typed, teamDomain: event.target.value })} />
        </Field>
        <Field label="AUD tag of the application" help="Left empty, the one GoodVibes is set up with.">
          <input {...AS_TYPED} className="gv-input gv-mono" value={typed.expectedAud} onChange={(event) => setTyped({ ...typed, expectedAud: event.target.value })} />
        </Field>
        <span><button type="submit" className="gv-btn" disabled={isOff || !typed.jwt.trim()}>Check it</button></span>
      </form>
    </Collapsible>
  );
}
