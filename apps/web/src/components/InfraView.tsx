/** The user's machines and what GoodVibes uses on them and around them, each on a page of its own. */
import { Suspense } from 'react';
import { Cloud, Globe, KeyRound, Link2, Mic, Network, Server, Terminal } from 'lucide-react';
import { MACHINE_GROUP_MODULE, type ClientRuntimeState } from '@goodvibes/client-runtime';
import { lazy } from '../lib/lazy-part.ts';
import { MACHINE_PAGE_MODULES } from '../lib/page-modules.ts';
import { usePlaceState } from '../lib/page-state.ts';
import type { Machine } from '../lib/pooled-machines.ts';
import { isSwitchedOff, pageFor, pagesFor, type PageCalls } from '../lib/rights.ts';
import type { ScreenPart } from '../lib/use-client-calls.ts';
import { useOnNew } from '../lib/use-on-change.ts';
import type { WayIn } from '../lib/work-deeplink.ts';
import { BrowserPages } from './BrowserPages.tsx';
import { ConnectedHosts } from './ConnectedHosts.tsx';
import { LinkedComputers } from './LinkedComputers.tsx';
import { MachineGroup, type OtherMachine } from './MachineGroup.tsx';
import { OnePassword } from './OnePassword.tsx';
import { ReadAloud } from './ReadAloud.tsx';
import { Tab } from './Tab.tsx';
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

type Page = (typeof PAGES)[number][0];

const PAGE_CALLS: PageCalls<Page> = {
  machines: 'full',
  ssh: 'full',
  links: 'full',
  tailscale: 'tailscale.status',
  cloudflare: 'full',
  browser: 'full',
  voice: 'voice.providers',
  onepassword: 'full',
};

/** The connections of this app, as the start page holds them. */
export interface AppConnections {
  readonly machines: readonly Machine[];
  readonly activeEnvironmentId?: string | undefined;
  readonly others: readonly OtherMachine[];
  readonly onSelectEnvironment?: ((environmentId: string) => void) | undefined;
  readonly onDisconnectEnvironment?: ((environmentId: string) => void) | undefined;
}

export function InfraView({ state, connections, asked, ...part }: ScreenPart & {
  readonly state: ClientRuntimeState;
  readonly connections: AppConnections;
  /** Where somebody was led to, with another number each time. */
  readonly asked?: { readonly page: WayIn; readonly seq?: number | undefined } | undefined;
}) {
  const [wantedPage, setPage] = usePlaceState<(typeof PAGES)[number][0]>('infra', 'machines');
  const pages = PAGES.filter(([id]) => pagesFor<Page>(state, PAGE_CALLS, MACHINE_PAGE_MODULES)(id));
  const page = pageFor<Page>(state, PAGE_CALLS, wantedPage, MACHINE_PAGE_MODULES);
  useOnNew([asked?.seq], () => {
    if (asked) setPage(asked.page);
  });
  const { machines, activeEnvironmentId, others, onSelectEnvironment, onDisconnectEnvironment } = connections;
  return (
    <div className="gv-dest-stack">
      {pages.length > 1 && (
        <div className="gv-row-wrap" role="group" aria-label="Machines and what is on them">
          {pages.map(([id, label, Icon]) => (
            <button key={id} type="button" className={`gv-btn ${page === id ? 'gv-btn-accent' : ''}`} aria-pressed={page === id} onClick={() => setPage(id)}>
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      )}
      <Tab id="machines" shown={page}>
        <div className="gv-dest-grid">
          <ConnectedHosts hosts={machines} currentId={activeEnvironmentId} onSwitch={onSelectEnvironment} onDisconnect={onDisconnectEnvironment} onNotify={part.onNotify} />
          {!isSwitchedOff(state, MACHINE_GROUP_MODULE) && <MachineGroup {...part} others={others} changes={state.listChanges?.['machines']} />}
        </div>
      </Tab>
      <Tab id="ssh" shown={page}>
        <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
          <SshPage {...part} changes={state.listChanges?.sshHosts} />
        </Suspense>
      </Tab>
      <Tab id="links" shown={page}><LinkedComputers {...part} changes={state.listChanges?.linkedComputers} /></Tab>
      <Tab id="tailscale" shown={page}><TailscaleAccess {...part} /></Tab>
      <Tab id="cloudflare" shown={page}>
        <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
          <CloudflareOperatorPanel {...part} />
        </Suspense>
      </Tab>
      <Tab id="browser" shown={page}><BrowserPages {...part} changes={state.listChanges?.browser} /></Tab>
      <Tab id="voice" shown={page}><ReadAloud {...part} /></Tab>
      <Tab id="onepassword" shown={page}><OnePassword {...part} /></Tab>
    </div>
  );
}
