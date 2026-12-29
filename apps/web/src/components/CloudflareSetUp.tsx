/** How it stands with reaching GoodVibes through Cloudflare, the key for it, and setting it up. */
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Cloud } from 'lucide-react';
import {
  DELETE_EVERYTHING, GOODVIBES_HERE, REMOTE_ACCESS_COMPONENTS, hasStores, isTunnelOpen, made, tunnelLine,
  type CloudflarePart, type CloudflarePlaces, type CloudflareStatus, type DeployedThing, type Named, type Step,
} from '../lib/cloudflare.ts';
import { usePlaceState } from '../lib/page-place.ts';
import { useReadings } from '../lib/readings.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { Fold } from './Fold.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SecretInput } from './SecretInput.tsx';

const SMALL = { fontSize: 12 } as const;

interface Typed {
  readonly hostname?: string;
  readonly address?: string;
  readonly tunnel?: string;
  readonly emails?: string;
}

interface Requirement {
  readonly permission: string;
  readonly scope: 'account' | 'zone' | 'user';
  readonly reason: string;
}

const SCOPES = { account: 'Account', zone: 'Zone', user: 'User' } as const;

/** What was left out or went wrong. What went well needs no line of its own. */
const toSay = (steps: readonly Step[] = []): readonly Step[] => steps.filter(({ status, message }) => status !== 'ok' && message);

export function CloudflareSetUp({ client, call, act, isOff, status, account, zone, onPlaces, onDone, children }: CloudflarePart & {
  readonly status: CloudflareStatus;
  readonly account: Named | undefined;
  readonly zone: Named | undefined;
  /** What the key that was typed can see. */
  readonly onPlaces: (places: CloudflarePlaces) => void;
  /** `keyFor` is the account that GoodVibes has a new key for. */
  readonly onDone: (keyFor?: string) => void;
  /** The choice of the account and the domain. */
  readonly children: ReactNode;
}) {
  const [key, setKey] = useState('');
  const [keyName, setKeyName] = usePlaceState('typed.cloudflare.keyName', '');
  const [typed, setTyped] = useState<Typed>({});
  const [steps, setSteps] = useState<readonly Step[]>([]);
  const [isSwitchingOff, setSwitchingOff] = useState(false);
  const { config, configured, tunnelConnector } = status;
  const hasKey = configured.apiToken;
  const form = {
    hostname: typed.hostname ?? config.daemonHostname,
    address: typed.address ?? (config.daemonBaseUrl || GOODVIBES_HERE),
    tunnel: typed.tunnel ?? config.tunnelName,
    emails: typed.emails ?? '',
  };
  const type = (change: Typed): void => setTyped((now) => ({ ...now, ...change }));
  const where = { ...(account ? { accountId: account.id } : {}), ...(zone ? { zoneId: zone.id } : {}) };

  /** The account that a key is for. When it doesn't work in the chosen one, those that it works in can be chosen, too. */
  const accountFor = async (apiToken: string): Promise<string> => {
    const found = await call('cloudflare.resources.list', { ...(account ? { accountId: account.id } : {}), apiToken, includeResources: false }) as CloudflarePlaces;
    const wanted = account ?? found.selectedAccount;
    // Not every key may read the accounts.
    if (wanted && (found.accounts.length === 0 || found.accounts.some(({ id }) => id === wanted.id))) {
      onPlaces(found);
      return wanted.id;
    }
    onPlaces({ ...found, selectedAccount: undefined });
    if (found.accounts.length === 0) throw new Error(found.warnings[0] ?? 'This key works for no account.');
    throw new Error(account
      ? `This key doesn't work in the account "${account.name}". Choose the one it is for, then press the button again.`
      : found.accounts.length > 1
        ? 'This key works for several accounts. Choose one, then press the button again.'
        : 'This key is for another account than before. Choose that one, then press the button again.');
  };

  const saveKey = (event: FormEvent): void => {
    event.preventDefault();
    const bootstrapToken = key.trim();
    const emptied = emptiedSince();
    let accountId: string | undefined;
    void act(async () => {
      accountId = await accountFor(bootstrapToken);
      const tokenName = keyName.trim();
      const makeKey = async (how: { readonly reuse?: false } = {}) => await call('cloudflare.token.create', {
        ...where, ...how, accountId, bootstrapToken, components: REMOTE_ACCESS_COMPONENTS, persistConfig: true, storeApiToken: true,
        ...(tokenName ? { tokenName } : {}),
      }) as { readonly reused: boolean; readonly tokenName: string; readonly warnings: readonly string[] };
      let answer = await makeKey();
      // A key that still works stays, with the name it has. Another name takes a new key, and the earlier one is deleted.
      if (answer.reused && tokenName && answer.tokenName !== tokenName) answer = await makeKey({ reuse: false });
      return ['GoodVibes has its own key for Cloudflare now.', ...answer.warnings].join(' ');
    }).then((isSaved) => {
      if (isSaved) setKey(emptied(key));
      // Before the account is known nothing is changed, and what can be chosen stays.
      if (accountId) onDone(isSaved ? accountId : undefined);
    });
  };

  const setUp = (event: FormEvent): void => {
    event.preventDefault();
    const emails = form.emails.split(/[,\s]+/).filter(Boolean);
    void act(async () => {
      setSteps([]);
      const done = await call('cloudflare.provision', {
        ...where,
        daemonHostname: form.hostname.trim(),
        ...(form.address.trim() ? { tunnelServiceUrl: form.address.trim() } : {}),
        ...(form.tunnel.trim() ? { tunnelName: form.tunnel.trim() } : {}),
        ...(emails.length > 0 ? { accessAllowedEmails: emails } : {}),
        components: REMOTE_ACCESS_COMPONENTS,
        startConnector: true,
        persistConfig: true,
      }) as { readonly ok: boolean; readonly steps: readonly Step[] };
      setSteps(toSay(done.steps));
      if (!done.ok) throw new Error('Not everything could be set up. What is missing stands below.');
      return `Set up. ${form.hostname.trim()} leads to GoodVibes as soon as the tunnel is open.`;
    }).then((isDone) => {
      if (isDone) setTyped((now) => (now === typed ? {} : now));
      onDone();
    });
  };

  const switchOff = (isDeleted: boolean): void => {
    setSwitchingOff(false);
    void act(async () => {
      const done = await call('cloudflare.disable', {
        ...(isDeleted ? DELETE_EVERYTHING : {}),
        persistConfig: true,
      }) as { readonly steps: readonly Step[]; readonly remainingDeployed: readonly DeployedThing[] };
      setSteps(toSay(done.steps));
      if (!isDeleted) return 'Switched off. What GoodVibes made at Cloudflare is still there.';
      if (made(done.remainingDeployed).length > 0) {
        throw new Error('Switched off, but not everything that GoodVibes made at Cloudflare is deleted. What stays, and why, stands below.');
      }
      return `Switched off, and what GoodVibes had made at Cloudflare is deleted.${configured.operationalToken ? ' Only its key stays, for the next time.' : ''}`;
    }).then(() => onDone());
  };

  const connector = (isOpened: boolean): void => {
    void act(async () => {
      await call(isOpened ? 'cloudflare.connector.start' : 'cloudflare.connector.stop', {});
      return isOpened ? 'The tunnel is being opened.' : 'The tunnel is closed.';
    }).then(() => onDone());
  };

  const isOpen = isTunnelOpen(status);
  // The state of the tunnel stands above already.
  const warnings = status.warnings.filter((warning) => !tunnelConnector?.detail || !warning.includes(tunnelConnector.detail));
  return (
    <>
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong className="gv-row"><Cloud size={14} /> Reach GoodVibes through Cloudflare</strong>
        <div className="gv-muted" style={SMALL}>
          Your own domain leads to GoodVibes through a tunnel of Cloudflare, and Cloudflare asks who you are before it opens the page.
        </div>
        <div role="status">{tunnelLine(status)}</div>
        {warnings.map((warning) => <div key={warning} className="gv-banner-warn" style={SMALL}>{warning}</div>)}
        {(configured.tunnel || status.enabled || status.deployed.length > 0) && (
          <div className="gv-row-wrap">
            {configured.tunnel && !isOpen && <button type="button" className="gv-btn" disabled={isOff} onClick={() => connector(true)}>Open the tunnel</button>}
            {/* After a failure GoodVibes goes on trying to open it. */}
            {configured.tunnel && (isOpen || tunnelConnector?.state === 'failed') && (
              <button type="button" className="gv-btn" disabled={isOff} onClick={() => connector(false)}>Close the tunnel</button>
            )}
            <button type="button" className="gv-btn gv-btn-danger" disabled={isOff} onClick={() => setSwitchingOff(true)}>Switch off</button>
          </div>
        )}
        {status.deployed.length > 0 && (
          <Fold name="cloudflare.made" title="What GoodVibes has at Cloudflare">
            <ul style={{ ...SMALL, margin: '6px 0 0', paddingLeft: 18, overflowWrap: 'anywhere' }}>
              {/* Two accounts can have something of the same name. */}
              {status.deployed.map(({ kind, id, message }) => <li key={`${kind}:${id}:${message}`}>{message}</li>)}
            </ul>
          </Fold>
        )}
      </div>

      <form className="gv-card gv-dest-stack" style={{ gap: 10 }} onSubmit={saveKey}>
        <strong>Key for Cloudflare</strong>
        <Field
          label={hasKey ? 'New key' : 'API token'}
          help={`${hasKey ? 'GoodVibes has one. ' : ''}With the token you give here GoodVibes makes one for itself that may do less. Yours is not kept.`}
        >
          <SecretInput {...AS_TYPED} className="gv-input gv-mono" autoComplete="new-password" value={key} onText={setKey} />
        </Field>
        <Rights client={client} />
        <Field label="What Cloudflare calls the new key (if you like)">
          <input {...AS_TYPED} className="gv-input" maxLength={120} value={keyName} onChange={(event) => setKeyName(event.target.value)} />
        </Field>
        {!hasKey && children}
        <span>
          <button type="submit" className={`gv-btn ${hasKey ? '' : 'gv-btn-accent'}`} disabled={isOff || !key.trim()}>Make a key for GoodVibes</button>
        </span>
      </form>

      {hasKey && (
        <form className="gv-card gv-dest-stack" style={{ gap: 10 }} onSubmit={setUp}>
          <strong>{configured.tunnel ? 'Change how it is set up' : 'Set it up'}</strong>
          {children}
          <Field label="Name on the internet">
            <input {...AS_TYPED} className="gv-input" placeholder={`goodvibes.${zone?.name ?? 'example.com'}`} value={form.hostname} onChange={(event) => type({ hostname: event.target.value })} />
          </Field>
          <Field
            label="Email addresses that get in"
            help={`Several with a comma between them. Cloudflare sends a code there before it opens the page. ${configured.tunnel ? 'Left empty, nothing changes.' : 'Without an address nobody can open it in a browser.'}`}
          >
            <input {...AS_TYPED} className="gv-input" placeholder="me@example.com" value={form.emails} onChange={(event) => type({ emails: event.target.value })} />
          </Field>
          <Fold name="cloudflare.more" title="More">
            <div className="gv-dest-stack" style={{ gap: 10, marginTop: 8 }}>
              <Field label="Address of GoodVibes on its computer" help="The name on the internet leads there.">
                <input {...AS_TYPED} className="gv-input" placeholder={GOODVIBES_HERE} value={form.address} onChange={(event) => type({ address: event.target.value })} />
              </Field>
              <Field label="Name of the tunnel">
                <input {...AS_TYPED} className="gv-input" value={form.tunnel} onChange={(event) => type({ tunnel: event.target.value })} />
              </Field>
            </div>
          </Fold>
          <span>
            <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !form.hostname.trim() || !account}>{configured.tunnel ? 'Save' : 'Set up'}</button>
          </span>
        </form>
      )}
      {steps.length > 0 && (
        <div className="gv-card gv-dest-stack" style={{ gap: 6 }} role="status">
          <strong>What was left out or went wrong</strong>
          {steps.map(({ name, message }, index) => <div key={`${name}:${index}`} style={{ ...SMALL, overflowWrap: 'anywhere' }}>{message}</div>)}
        </div>
      )}
      <ConfirmDialog
        open={isSwitchingOff}
        title="Switch this off?"
        message={`The tunnel is closed, and GoodVibes can't be reached through Cloudflare any more. What GoodVibes made at Cloudflare can stay there for the next time, or be deleted: the tunnel, the name${
          hasStores(status.deployed) ? ', who gets in, and the queues and stores with everything in them.' : ' and who gets in.'}`}
        confirmLabel="Switch off"
        danger
        alternative={{ label: 'Switch off and delete', onChoose: () => switchOff(true) }}
        onConfirm={() => switchOff(false)}
        onCancel={() => setSwitchingOff(false)}
      />
    </>
  );
}

/** What the key has to be allowed at Cloudflare, read when it is opened. */
function Rights({ client }: Pick<CloudflarePart, 'client'>) {
  const [isShown, setShown] = usePlaceState('fold.cloudflare.rights', false);
  const [rights, setRights] = useState<readonly Requirement[]>([]);
  const { readings, read } = useReadings(client);
  const load = (isByPerson: boolean): Promise<void> => read<{ readonly requirements: readonly Requirement[] }>(
    'rights', 'cloudflare.token.requirements.get', { components: REMOTE_ACCESS_COMPONENTS, includeBootstrap: true },
    ({ requirements }) => setRights(requirements), { isByPerson },
  );
  useEffect(() => {
    if (isShown) void load(false);
  }, [client, isShown]);
  return (
    <details open={isShown} onToggle={(event) => setShown(event.currentTarget.open)}>
      <summary>What the token has to be allowed</summary>
      {isShown && (
        <div className="gv-dest-stack" style={{ gap: 6, marginTop: 6 }}>
          <div className="gv-muted" style={SMALL}>You make it at Cloudflare under My Profile, API Tokens.</div>
          <ReadingLine reading={readings['rights']} what="The rights" onLoad={() => void load(true)} />
          {rights.map(({ permission, scope, reason }) => (
            <div key={`${scope}:${permission}`} style={SMALL}><strong>{SCOPES[scope]}: {permission}</strong> <span className="gv-muted">{reason}</span></div>
          ))}
        </div>
      )}
    </details>
  );
}
