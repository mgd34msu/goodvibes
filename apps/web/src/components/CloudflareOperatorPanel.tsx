/** Reaching GoodVibes through Cloudflare, and what there is in the account at Cloudflare. */
import { useEffect, useState } from 'react';
import { useSwitchings } from '../lib/use-changes.ts';
import type { CloudflarePlaces, CloudflareStatus, Named } from '../lib/cloudflare.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useReadings, type Reading, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { CloudflareAccess } from './CloudflareAccess.tsx';
import { CloudflareNames } from './CloudflareNames.tsx';
import { CloudflareSetUp } from './CloudflareSetUp.tsx';
import { CloudflareTunnels } from './CloudflareTunnels.tsx';
import { CloudflareWorkers } from './CloudflareWorkers.tsx';
import { Field } from './FormField.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { Tab } from './Tab.tsx';

const TABS = [['tunnels', 'Tunnels'], ['names', 'Names (DNS)'], ['access', 'Who gets in'], ['workers', 'Workers']] as const;

/** What is found and not known yet. */
const moreOf = <T extends Named>(known: readonly T[], found: readonly T[]): readonly T[] => found.filter(({ id }) => !known.some((one) => one.id === id));

/** An account or a zone is only asked for where there is more than one. */
function Choice({ label, items, value, onChoose }: {
  readonly label: string;
  readonly items: readonly Named[];
  readonly value: string | undefined;
  readonly onChoose: (id: string) => void;
}) {
  if (items.length === 0 || (items.length === 1 && items[0]?.id === value)) return null;
  return (
    <Field label={label}>
      <select className="gv-select" value={value ?? ''} onChange={(event) => onChoose(event.target.value)}>
        {value === undefined && <option value="">Choose one</option>}
        {items.map(({ id, name }) => <option key={id} value={id}>{name || id}</option>)}
      </select>
    </Field>
  );
}

export function CloudflareOperatorPanel({ client, call, isConnected, onNotify }: ScreenPart) {
  const [status, setStatus] = useState<CloudflareStatus>();
  const [places, setPlaces] = useState<CloudflarePlaces>();
  const [chosen, setChosen] = usePlaceState<{ readonly accountId?: string; readonly zoneId?: string }>('cloudflare.chosen', {});
  const [tab, setTab] = usePlaceState<(typeof TABS)[number][0]>('cloudflare', 'tunnels');
  /** The accounts that only a key works in that was typed and isn't saved. */
  const [unsaved, setUnsaved] = useState<readonly string[]>([]);
  const [changes, setChanges] = useState(0);
  const { readings, read, note } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setStatus(undefined);
    setPlaces(undefined);
    setUnsaved([]);
    setChosen({});
  });

  const readStatus = (why?: WhyRead): Promise<void> => read('status', 'cloudflare.status', {}, setStatus, why);
  const readPlaces = (why?: WhyRead): Promise<void> => read('places', 'cloudflare.resources.list', { ...chosen, includeResources: false }, setPlaces, why);
  const switchings = useSwitchings();
  useEffect(() => {
    if (isConnected) void readStatus();
  }, [client, isConnected, switchings]);
  const hasKey = status?.configured.apiToken === true;
  useEffect(() => {
    if (isConnected && hasKey && !unsaved.includes(chosen.accountId ?? '')) void readPlaces({ isOther: true });
  }, [client, isConnected, hasKey, chosen, changes]);
  // Nobody says when the tunnel has opened or closed. After a failure it is opened again by itself.
  const tunnel = status?.tunnelConnector?.state;
  const readEveryMs = tunnel === 'starting' || tunnel === 'failed' ? 2_000 : tunnel === 'connected' ? 10_000 : undefined;
  useEffect(() => {
    if (!isConnected || !readEveryMs) return;
    const timer = setInterval(() => void readStatus(), readEveryMs);
    return () => clearInterval(timer);
  }, [client, isConnected, readEveryMs]);

  // What was chosen counts at once: as long as there is no key, the service can't be asked again.
  const account = places?.accounts.find(({ id }) => id === chosen.accountId) ?? places?.selectedAccount;
  const zones = places?.zones.filter(({ accountId }) => !accountId || accountId === account?.id) ?? [];
  const zone = zones.find(({ id }) => id === (chosen.zoneId ?? places?.selectedZone?.id)) ?? (zones.length === 1 ? zones[0] : undefined);
  /** How it stands with the domains of an account that was chosen after the last answer: none of them are shown yet. */
  const readingOfOther = (): Reading | undefined => {
    const reading = readings['places'];
    if (!reading || isUpToDate(reading)) return undefined;
    return { ...reading, isShown: false, waits: reading.waits && (reading.waits === 'closed' ? 'closed' : 'unread') };
  };
  // The list of tunnels says whether each is open.
  const part = { client, call, act, isOff: isBusy || !isConnected, changes: `${changes} ${tunnel === 'connected'}` };
  if (readings['status']?.isOff) {
    return <ModuleOffNotice client={client} call={call} moduleId="mod-cloudflare" onOn={() => void readStatus({ isByPerson: true })} onError={tellError}>Cloudflare is switched off.</ModuleOffNotice>;
  }
  return (
    <div className="gv-dest-stack" data-testid="cloudflare-operator-panel">
      <LoadStatusLine reading={readings['status']} what="The settings for Cloudflare" onLoad={() => void readStatus({ isByPerson: true })} />
      {status && (
        <CloudflareSetUp
          {...part}
          status={status}
          account={account}
          zone={zone}
          onPlaces={(found) => {
            if (hasKey && places) {
              const accounts = moreOf(places.accounts, found.accounts);
              setUnsaved((now) => [...now, ...accounts.map(({ id }) => id)]);
              setPlaces({ ...places, accounts: [...places.accounts, ...accounts], zones: [...places.zones, ...moreOf(places.zones, found.zones)] });
            } else setPlaces(found);
            note('places');
          }}
          onDone={(keyFor) => {
            if (keyFor) {
              setUnsaved([]);
              setChosen((now) => (now.accountId && now.accountId !== keyFor ? { accountId: keyFor } : now));
            }
            void readStatus();
            setChanges((now) => now + 1);
          }}
        >
          {places && (
            <>
              <Choice label="Account at Cloudflare" items={places.accounts} value={account?.id} onChoose={(accountId) => setChosen({ accountId })} />
              <Choice
                label="Domain at Cloudflare"
                items={zones}
                value={zone?.id}
                onChoose={(zoneId) => setChosen({ ...(account ? { accountId: account.id } : {}), zoneId })}
              />
              {places.warnings.map((warning) => <div key={warning} className="gv-banner-warn" style={{ fontSize: 12 }}>{warning}</div>)}
            </>
          )}
          {hasKey && <LoadStatusLine reading={readings['places']} what="Your accounts and domains" onLoad={() => void readPlaces({ isByPerson: true })} />}
        </CloudflareSetUp>
      )}
      {hasKey && account && !unsaved.includes(account.id) && (
        <div className="gv-card gv-dest-stack" style={{ gap: 10 }}>
          <div className="gv-row-wrap" style={{ gap: 6 }} role="group" aria-label="What there is at Cloudflare">
            {TABS.map(([id, label]) => (
              <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} aria-pressed={tab === id} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </div>
          <Tab id="tunnels" shown={tab}><CloudflareTunnels {...part} key={account.id} accountId={account.id} /></Tab>
          <Tab id="names" shown={tab}>
            {zone
              ? <CloudflareNames {...part} key={zone.id} zone={zone} />
              : zones.length > 0 || places?.selectedAccount?.id === account.id
                ? (
                  <div className="gv-muted">
                    {/* What could not be read stands above. */}
                    {zones.length > 0 ? 'Choose a domain above first.' : places?.warnings.length ? 'No domain of this account is known.' : 'This account has no domain.'}
                  </div>
                )
                // What is there is still of the account before.
                : <LoadStatusLine reading={readingOfOther()} what="The domains of this account" onLoad={() => void readPlaces({ isByPerson: true })} />}
          </Tab>
          <Tab id="access" shown={tab}><CloudflareAccess {...part} key={account.id} accountId={account.id} /></Tab>
          <Tab id="workers" shown={tab}><CloudflareWorkers {...part} key={account.id} accountId={account.id} /></Tab>
        </div>
      )}
    </div>
  );
}
