/** Reaching GoodVibes through Cloudflare, and what there is in the account at Cloudflare. */
import { useEffect, useState } from 'react';
import type { CloudflarePlaces, CloudflareStatus, Named } from '../lib/cloudflare.ts';
import { usePlaceState } from '../lib/page-place.ts';
import { useReadings, type WhyRead } from '../lib/readings.ts';
import { useAct } from '../lib/use-act.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { CloudflareAccess } from './CloudflareAccess.tsx';
import { CloudflareNames } from './CloudflareNames.tsx';
import { CloudflareSetUp } from './CloudflareSetUp.tsx';
import { CloudflareTunnels } from './CloudflareTunnels.tsx';
import { CloudflareWorkers } from './CloudflareWorkers.tsx';
import { Field } from './FormField.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';
import { Tab } from './Tab.tsx';

const TABS = [['tunnels', 'Tunnels'], ['names', 'Names (DNS)'], ['access', 'Who gets in'], ['workers', 'Workers']] as const;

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
  const [changes, setChanges] = useState(0);
  const { readings, read, note } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setStatus(undefined);
    setPlaces(undefined);
    setChosen({});
  });

  const readStatus = (why?: WhyRead): Promise<void> => read('status', 'cloudflare.status', {}, setStatus, why);
  const readPlaces = (why?: WhyRead): Promise<void> => read('places', 'cloudflare.resources.list', { ...chosen, includeResources: false }, setPlaces, why);
  useEffect(() => {
    if (isConnected) void readStatus();
  }, [client, isConnected]);
  const hasKey = status?.configured.apiToken === true;
  useEffect(() => {
    if (isConnected && hasKey) void readPlaces();
  }, [client, isConnected, hasKey, chosen]);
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
  // The list of tunnels says whether each is open.
  const part = { client, call, act, isOff: isBusy || !isConnected, changes: `${changes} ${tunnel === 'connected'}` };
  if (readings['status']?.isOff) {
    return <SwitchedOff client={client} call={call} moduleId="mod-cloudflare" onOn={() => void readStatus({ isByPerson: true })} onError={tellError}>Cloudflare is switched off.</SwitchedOff>;
  }
  return (
    <div className="gv-dest-stack" data-testid="cloudflare-operator-panel">
      <ReadingLine reading={readings['status']} what="The settings for Cloudflare" onLoad={() => void readStatus({ isByPerson: true })} />
      {status && (
        <CloudflareSetUp
          {...part}
          status={status}
          account={account}
          zone={zone}
          onPlaces={(found) => {
            setPlaces(found);
            note('places');
          }}
          onDone={() => {
            void readStatus();
            if (hasKey) void readPlaces();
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
          {hasKey && <ReadingLine reading={readings['places']} what="Your accounts and domains" onLoad={() => void readPlaces({ isByPerson: true })} />}
        </CloudflareSetUp>
      )}
      {hasKey && account && (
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
              : <div className="gv-muted">{zones.length > 0 ? 'Choose a domain above first.' : 'This account has no domain.'}</div>}
          </Tab>
          <Tab id="access" shown={tab}><CloudflareAccess {...part} key={account.id} accountId={account.id} /></Tab>
          <Tab id="workers" shown={tab}><CloudflareWorkers {...part} key={account.id} accountId={account.id} /></Tab>
        </div>
      )}
    </div>
  );
}
