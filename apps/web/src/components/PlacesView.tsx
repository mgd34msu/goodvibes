/** What GoodVibes is connected to, and from where it is reached: a page for each. */
import { Suspense, useEffect, useState } from 'react';
import { Blocks, Clock, Globe, KeyRound, MessageSquare, Plug, Power, Radio, Server, Smartphone } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { useAskedTab } from '../lib/use-navigation-target.ts';
import { lazy } from '../lib/lazy-part.ts';
import { usePlaceState } from '../lib/page-state.ts';
import type { PhoneNodeExecutor } from '../lib/phone-node.ts';
import { PLACES_MODULES } from '../lib/page-modules.ts';
import { pageFor, pagesFor, type PageCalls } from '../lib/rights.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useOnNew } from '../lib/use-on-change.ts';
import { panelPlaceOf, usePluginPanelsOf } from '../lib/use-plugin-panels.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { resolveTabDeepLink, type TabDeepLinkRequest, type WayIn } from '../lib/work-deeplink.ts';
import { Channels } from './Channels.tsx';
import { InfraView, type AppConnections } from './InfraView.tsx';
import { McpServers } from './McpServers.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';
import { PhoneNodeView } from './PhoneNodeView.tsx';
import { RemoteAccess } from './RemoteAccess.tsx';
import { SavedKeys } from './SavedKeys.tsx';
import { SchedulesPanel } from './SchedulesPanel.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { Tab } from './Tab.tsx';

const PluginPanelsTab = lazy(() => import('./PluginPanelsOnPage.tsx'));
const PowerControls = lazy(() => import('./PowerControls.tsx').then((m) => ({ default: m.PowerControls })));

const TABS = [
  ['mcp', 'MCP Servers', Plug],
  ['secrets', 'Keys and Passwords', KeyRound],
  ['schedules', 'Schedules', Clock],
  ['channels', 'Channels', MessageSquare],
  ['remote', 'Remote Access', Radio],
  ['phone', 'Phone', Smartphone],
  ['power', 'Keep Awake', Power],
  ['infra', 'Machines', Server],
  ['plugins', 'Plugins', Blocks],
] as const;

export type PlacesTab = (typeof TABS)[number][0];

const TAB_CALLS: PageCalls<PlacesTab> = {
  // The only page here that is about the device itself, not about what GoodVibes is connected to
  phone: 'all',
  mcp: 'mcp.servers.list',
  secrets: 'secrets.list',
  schedules: 'schedules.list',
  channels: 'full',
  remote: 'full',
  power: 'power.status',
  infra: 'tailscale.status',
  plugins: 'plugins.listPanels',
};

const NO_CONNECTIONS: AppConnections = { machines: [], others: [] };

export function PlacesView({ client, state, activeProjectId, activeCwd, initialTab, phoneExecutor, connections = NO_CONNECTIONS, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeProjectId?: string | undefined;
  readonly activeCwd?: string | undefined;
  /** Tailscale, Cloudflare and the linked computers are among the pages about the machines. */
  readonly initialTab?: PlacesTab | TabDeepLinkRequest<PlacesTab | WayIn> | undefined;
  readonly phoneExecutor?: PhoneNodeExecutor | undefined;
  readonly connections?: AppConnections | undefined;
  readonly onNotify: Notify;
}) {
  const { tab: asked, seq } = resolveTabDeepLink<PlacesTab | WayIn>(initialTab);
  const isWayIn = asked === 'tailscale' || asked === 'cloudflare' || asked === 'links';
  const wayIn = isWayIn ? asked : undefined;
  const wanted = isWayIn ? 'infra' : asked;
  const [wantedTab, setTab] = usePlaceState<PlacesTab>('places', wanted ?? 'mcp');
  const { pageRef } = useAskedTab('places', (next) => setTab(TABS.find(([id]) => id === next)?.[0] ?? 'mcp'));
  const isPage = pagesFor<PlacesTab>(state, TAB_CALLS, PLACES_MODULES);
  const plugins = usePluginPanelsOf('places', {
    client, isShown: state.connection === 'connected' && isPage('plugins'), isOpen: wantedTab === 'plugins', place: panelPlaceOf(state, { projectId: activeProjectId }), onNotify,
  });
  const tabs = TABS.filter(([id]) => isPage(id) && (id !== 'plugins' || plugins.isThere));
  const tab = pageFor<PlacesTab>(state, TAB_CALLS, wantedTab === 'plugins' && !plugins.isThere ? 'mcp' : wantedTab, PLACES_MODULES);
  const [areSchedulesOff, setSchedulesOff] = useState(false);
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const { tellError } = useClientCalls(client, onNotify, () => setSchedulesOff(false));
  useOnNew([wanted, seq], () => {
    if (wanted) setTab(wanted);
  });
  // They may have been switched on elsewhere, and their page finds out by itself.
  useEffect(() => {
    if (state.connection === 'connected') setSchedulesOff(false);
  }, [tab, state.connection, state.listChanges?.modules]);

  const part = { client, call: callWithStepUp, isConnected: state.connection === 'connected', onNotify };
  const { projects } = state;
  return (
    <div ref={pageRef} className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><Globe size={18} /> Places</h2>
          <div className="gv-muted">
            {tabs.length > 1 ? 'What GoodVibes is connected to, and from where you reach it.' : 'The device you reach GoodVibes from.'}
          </div>
        </div>
        {tabs.length > 1 && (
          <div className="gv-row-wrap">
            {tabs.map(([id, label, Icon]) => (
              <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} aria-pressed={tab === id} onClick={() => setTab(id)}>
                <Icon size={13} /> {label}
              </button>
            ))}
          </div>
        )}
      </div>
      <Tab id="mcp" shown={tab}><McpServers {...part} changes={state.listChanges?.mcpServers} projects={projects} activeCwd={activeCwd} /></Tab>
      <Tab id="secrets" shown={tab}><SavedKeys {...part} changes={state.listChanges?.savedKeys} /></Tab>
      <Tab id="schedules" shown={tab}>
        {areSchedulesOff ? (
          <ModuleOffNotice client={client} call={callWithStepUp} moduleId="mod-schedules" onOn={() => setSchedulesOff(false)} onError={tellError}>Schedules are switched off.</ModuleOffNotice>
        ) : (
          <SchedulesPanel
            where="places"
            client={client}
            isConnected={part.isConnected}
            projects={projects}
            activeProjectId={activeProjectId}
            assistant={state.assistantProject}
            fleet={state.fleet}
            changes={state.listChanges?.schedules}
            onNotify={onNotify}
            onModuleOff={() => setSchedulesOff(true)}
          />
        )}
      </Tab>
      <Tab id="channels" shown={tab}><Channels {...part} changes={state.channelChanges} projects={projects} /></Tab>
      <Tab id="remote" shown={tab}>
        <RemoteAccess
          {...part}
          changes={state.listChanges?.devices}
          passkeyChanges={state.listChanges?.passkeys}
          relayChanges={state.listChanges?.relay}
          addressChanges={state.listChanges?.allowedOrigins}
          accessKeyChanges={state.listChanges?.accessKeys}
          savedKeyChanges={state.listChanges?.savedKeys}
          onError={tellError}
        />
      </Tab>
      <Tab id="phone" shown={tab}>
        <PhoneNodeView
          {...part}
          changes={state.listChanges?.devices}
          passkeyChanges={state.listChanges?.passkeys}
          executor={phoneExecutor}
          isPrimaryHost={connections.activeEnvironmentId === undefined || connections.activeEnvironmentId === 'default'}
        />
      </Tab>
      <Tab id="power" shown={tab}>
        <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
          <PowerControls {...part} changes={state.listChanges?.power} />
        </Suspense>
      </Tab>
      <Tab id="infra" shown={tab}><InfraView {...part} state={state} connections={connections} asked={wayIn && { page: wayIn, seq }} /></Tab>
      <Tab id="plugins" shown={tab}>
        <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
          <PluginPanelsTab plugins={plugins} client={client} isConnected={part.isConnected} onSelect={plugins.select} />
        </Suspense>
      </Tab>
      <StepUpVerificationModal open={pendingPrompt !== null} prompt={pendingPrompt} client={client} onCancel={handleCancel} onVerified={handleVerified} />
    </div>
  );
}
