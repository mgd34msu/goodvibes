/** The user's machines and what GoodVibes uses on them and around them, each on a page of its own. */
import { Suspense } from 'react';
import { Cloud, Globe, KeyRound, Link2, Mic, Network, Server, Terminal } from 'lucide-react';
import type { ClientRuntimeState, EnvironmentPoolRecord } from '@goodvibes/client-runtime';
import { lazy } from '../lib/lazy-part.ts';
import { usePlaceState } from '../lib/page-place.ts';
import type { ScreenPart } from '../lib/use-client-calls.ts';
import { BrowserPages } from './BrowserPages.tsx';
import { ConnectedHosts } from './ConnectedHosts.tsx';
import { LinkedComputers } from './LinkedComputers.tsx';
import { MachineGroup, type OtherMachine } from './MachineGroup.tsx';
import { OnePassword } from './OnePassword.tsx';
import { ReadAloud } from './ReadAloud.tsx';
import { TailscaleAccess } from './TailscaleAccess.tsx';

const CloudflareOperatorPanel = lazy(() =>
  import('./CloudflareOperatorPanel.tsx').then((m) => ({ default: m.CloudflareOperatorPanel })),
);
const SshPage = lazy(() => import('./SshPage.tsx').then((m) => ({ default: m.SshPage })));

const PAGES = [
  ['machines', 'Your Machines', Server],
  ['ssh', 'SSH Hosts', Terminal],
  ['links', 'Linked Computers', Link2],
  ['tailscale', 'Tailscale', Network],
  ['cloudflare', 'Cloudflare', Cloud],
  ['browser', 'Browser', Globe],
  ['voice', 'Voice', Mic],
  ['onepassword', '1Password', KeyRound],
] as const;

/** The connections of this app, as the start page holds them. */
export interface AppConnections {
  readonly poolEnvironments: readonly EnvironmentPoolRecord[];
  readonly activeEnvironmentId?: string | undefined;
  readonly others: readonly OtherMachine[];
  readonly onSelectEnvironment?: ((environmentId: string) => void) | undefined;
  readonly onDisconnectEnvironment?: ((environmentId: string) => void) | undefined;
}

export function InfraView({ state, connections, ...part }: ScreenPart & {
  readonly state: ClientRuntimeState;
  readonly connections: AppConnections;
}) {
  const [page, setPage] = usePlaceState<(typeof PAGES)[number][0]>('infra', 'machines');
  const { poolEnvironments, activeEnvironmentId, others, onSelectEnvironment, onDisconnectEnvironment } = connections;
  return (
    <div className="gv-dest-stack">
      <div className="gv-row-wrap" role="group" aria-label="Machines and what is on them">
        {PAGES.map(([id, label, Icon]) => (
          <button key={id} type="button" className={`gv-btn ${page === id ? 'gv-btn-accent' : ''}`} aria-pressed={page === id} onClick={() => setPage(id)}>
            <Icon size={13} /> {label}
          </button>
        ))}
      </div>
      {page === 'machines' && (
        <div className="gv-dest-grid">
          <ConnectedHosts hosts={poolEnvironments} currentId={activeEnvironmentId} onSwitch={onSelectEnvironment} onDisconnect={onDisconnectEnvironment} />
          <MachineGroup {...part} others={others} changes={state.listChanges?.['machines']} />
        </div>
      )}
      {page === 'ssh' && (
        <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
          <SshPage {...part} />
        </Suspense>
      )}
      {page === 'links' && <LinkedComputers {...part} />}
      {page === 'tailscale' && <TailscaleAccess {...part} />}
      {page === 'cloudflare' && (
        <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
          <CloudflareOperatorPanel {...part} />
        </Suspense>
      )}
      {page === 'browser' && <BrowserPages {...part} />}
      {page === 'voice' && <ReadAloud {...part} />}
      {page === 'onepassword' && <OnePassword {...part} />}
    </div>
  );
}
