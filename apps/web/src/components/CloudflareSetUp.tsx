/** How it stands with reaching GoodVibes through Cloudflare, the key for it, and setting it up. */
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Cloud } from 'lucide-react';
import {
  aboutEmails, aboutSwitchingOff, CLOUDFLARE_WORDS as WORDS, makeCloudflareKey, openOrCloseTunnel, placesOfKey, readCloudflareRights, rightText, setUpCloudflare, switchOffCloudflare,
  tunnelActions, tunnelLine, warningsBeside,
  type CloudflareDone, type CloudflarePlaces, type CloudflareRight, type CloudflareStatus, type CloudflareThing,
} from '@goodvibes/client-runtime/cloudflare';
import type { CloudflarePart } from '../lib/cloudflare.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { useReadings } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { Collapsible } from './Collapsible.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SecretInput } from './SecretInput.tsx';

const SMALL = { fontSize: 12 } as const;

interface Typed {
  readonly hostname?: string;
  readonly address?: string;
  readonly tunnel?: string;
  readonly emails?: string;
}

export function CloudflareSetUp({ client, call, act, isOff, status, account, zone, onPlaces, onDone, children }: CloudflarePart & {
  readonly status: CloudflareStatus;
  readonly account: CloudflareThing | undefined;
  readonly zone: CloudflareThing | undefined;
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
  const [leftOut, setLeftOut] = useState<readonly string[]>([]);
  const [isSwitchingOff, setSwitchingOff] = useState(false);
  const { config, configured } = status;
  const hasKey = configured.apiToken;
  const form = {
    hostname: typed.hostname ?? config.daemonHostname,
    address: typed.address ?? status.tunnelTarget,
    tunnel: typed.tunnel ?? config.tunnelName,
    emails: typed.emails ?? '',
  };
  const type = (change: Typed): void => setTyped((now) => ({ ...now, ...change }));
  const saveKey = (event: FormEvent): void => {
    event.preventDefault();
    const apiToken = key.trim();
    const emptied = emptiedSince();
    let accountId: string | undefined;
    void act(async () => {
      const found = await placesOfKey(call, apiToken, account);
      onPlaces(found.places);
      if ('why' in found) throw new Error(found.why);
      ({ accountId } = found);
      return makeCloudflareKey(call, { accountId, zone, apiToken, keyName, status });
    }).then((isSaved) => {
      if (isSaved) setKey(emptied(key));
      // Before the account is known nothing is changed, and what can be chosen stays.
      if (accountId) onDone(isSaved ? accountId : undefined);
    });
  };

  /** Does it, and shows what was left out or went wrong. */
  const follow = async (doing: Promise<CloudflareDone>): Promise<string> => {
    setLeftOut([]);
    const done = await doing;
    setLeftOut(done.leftOut);
    if (!done.isComplete) throw new Error(done.said);
    return done.said;
  };

  const setUp = (event: FormEvent): void => {
    event.preventDefault();
    void act(() => follow(setUpCloudflare(call, { account, zone, ...form }))).then((isDone) => {
      if (isDone) setTyped((now) => (now === typed ? {} : now));
      onDone();
    });
  };

  const switchOff = (isDeleted: boolean): void => {
    setSwitchingOff(false);
    void act(() => follow(switchOffCloudflare(call, isDeleted, status))).then(() => onDone());
  };

  const connector = (isOpened: boolean): void => {
    void act(() => openOrCloseTunnel(call, isOpened)).then(() => onDone());
  };

  const { canOpen, canClose, canSwitchOff } = tunnelActions(status);
  return (
    <>
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong className="gv-row"><Cloud size={14} /> Reach GoodVibes through Cloudflare</strong>
        <div className="gv-muted" style={SMALL}>{WORDS.about}</div>
        <div role="status">{tunnelLine(status)}</div>
        {warningsBeside(status).map((warning) => <div key={warning} className="gv-banner-warn" style={SMALL}>{warning}</div>)}
        {canSwitchOff && (
          <div className="gv-row-wrap">
            {canOpen && <button type="button" className="gv-btn" disabled={isOff} onClick={() => connector(true)}>Open the tunnel</button>}
            {canClose && <button type="button" className="gv-btn" disabled={isOff} onClick={() => connector(false)}>Close the tunnel</button>}
            <button type="button" className="gv-btn gv-btn-danger" disabled={isOff} onClick={() => setSwitchingOff(true)}>Switch off</button>
          </div>
        )}
        {status.deployed.length > 0 && (
          <Collapsible name="cloudflare.made" title={WORDS.made}>
            <ul style={{ ...SMALL, margin: '6px 0 0', paddingLeft: 18, overflowWrap: 'anywhere' }}>
              {/* Two accounts can have something of the same name. */}
              {status.deployed.map(({ kind, id, message }) => <li key={`${kind}:${id}:${message}`}>{message}</li>)}
            </ul>
          </Collapsible>
        )}
      </div>

      <form className="gv-card gv-dest-stack" style={{ gap: 10 }} onSubmit={saveKey}>
        <strong>Key for Cloudflare</strong>
        <Field
          label={hasKey ? 'New key' : 'API token'}
          help={`${hasKey ? 'GoodVibes has one. ' : ''}${WORDS.aboutKey}`}
        >
          <SecretInput {...AS_TYPED} className="gv-input gv-mono" autoComplete="new-password" value={key} onText={setKey} />
        </Field>
        <Rights client={client} />
        <Field label={WORDS.keyName}>
          <input {...AS_TYPED} className="gv-input" maxLength={120} value={keyName} onChange={(event) => setKeyName(event.target.value)} />
        </Field>
        {!hasKey && children}
        <span>
          <button type="submit" className={`gv-btn ${hasKey ? '' : 'gv-btn-accent'}`} disabled={isOff || !key.trim()}>{WORDS.makeKey}</button>
        </span>
      </form>

      {hasKey && (
        <form className="gv-card gv-dest-stack" style={{ gap: 10 }} onSubmit={setUp}>
          <strong>{configured.tunnel ? 'Change how it is set up' : 'Set it up'}</strong>
          {children}
          <Field label={WORDS.hostname}>
            <input {...AS_TYPED} className="gv-input" placeholder={`goodvibes.${zone?.name ?? 'example.com'}`} value={form.hostname} onChange={(event) => type({ hostname: event.target.value })} />
          </Field>
          <Field label={WORDS.emails} help={aboutEmails(configured.tunnel)}>
            <input {...AS_TYPED} className="gv-input" placeholder="me@example.com" value={form.emails} onChange={(event) => type({ emails: event.target.value })} />
          </Field>
          <Collapsible name="cloudflare.more" title="More">
            <div className="gv-dest-stack" style={{ gap: 10, marginTop: 8 }}>
              <Field label={WORDS.address} help={WORDS.aboutAddress}>
                <input {...AS_TYPED} className="gv-input" placeholder={status.tunnelTarget} value={form.address} onChange={(event) => type({ address: event.target.value })} />
              </Field>
              <Field label={WORDS.tunnel}>
                <input {...AS_TYPED} className="gv-input" value={form.tunnel} onChange={(event) => type({ tunnel: event.target.value })} />
              </Field>
            </div>
          </Collapsible>
          <span>
            <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !form.hostname.trim() || !account}>{configured.tunnel ? 'Save' : 'Set up'}</button>
          </span>
        </form>
      )}
      {leftOut.length > 0 && (
        <div className="gv-card gv-dest-stack" style={{ gap: 6 }} role="status">
          <strong>{WORDS.leftOut}</strong>
          {leftOut.map((message, index) => <div key={index} style={{ ...SMALL, overflowWrap: 'anywhere' }}>{message}</div>)}
        </div>
      )}
      <ConfirmDialog
        open={isSwitchingOff}
        title="Switch this off?"
        message={aboutSwitchingOff(status)}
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
  const [rights, setRights] = useState<readonly CloudflareRight[]>([]);
  const { readings, load } = useReadings(client);
  const read = (isByPerson: boolean): Promise<void> => load('rights', async (from, isNewest) => {
    const needed = await readCloudflareRights((method, params) => from.call(method, params));
    if (!isNewest()) return false;
    setRights(needed);
    return true;
  }, { isByPerson });
  useEffect(() => {
    if (isShown) void read(false);
  }, [client, isShown]);
  return (
    <details open={isShown} onToggle={(event) => setShown(event.currentTarget.open)}>
      <summary>What the token has to be allowed</summary>
      {isShown && (
        <div className="gv-dest-stack" style={{ gap: 6, marginTop: 6 }}>
          <div className="gv-muted" style={SMALL}>{WORDS.aboutRights}</div>
          <LoadStatusLine reading={readings['rights']} what="The rights" onLoad={() => void read(true)} />
          {rights.map((right) => (
            <div key={rightText(right)} style={SMALL}><strong>{rightText(right)}</strong> <span className="gv-muted">{right.reason}</span></div>
          ))}
        </div>
      )}
    </details>
  );
}
