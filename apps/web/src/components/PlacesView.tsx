/** What GoodVibes is connected to, and from where it is reached: a page for each. */
import { Suspense, useEffect, useState } from 'react';
import { Clock, Globe, KeyRound, MessageSquare, Plug, Power, Radio, Server, Smartphone } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { lazy } from '../lib/lazy-part.ts';
import { usePlaceState } from '../lib/page-place.ts';
import type { PhoneNodeExecutor } from '../lib/phone-node.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { resolveTabDeepLink, type TabDeepLinkRequest } from '../lib/work-deeplink.ts';
import { Channels } from './Channels.tsx';
import { InfraView, type AppConnections } from './InfraView.tsx';
import { McpServers } from './McpServers.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';
import { PhoneNodeView } from './PhoneNodeView.tsx';
import { RemoteAccess } from './RemoteAccess.tsx';
import { SavedKeys } from './SavedKeys.tsx';
import { SchedulesPanel } from './SchedulesPanel.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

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
] as const;

export type PlacesTab = (typeof TABS)[number][0];

const NO_CONNECTIONS: AppConnections = { poolEnvironments: [], others: [] };

export function PlacesView({ client, state, activeProjectId, activeCwd, initialTab, phoneExecutor, connections = NO_CONNECTIONS, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeProjectId?: string | undefined;
  readonly activeCwd?: string | undefined;
  readonly initialTab?: PlacesTab | TabDeepLinkRequest<PlacesTab> | undefined;
  readonly phoneExecutor?: PhoneNodeExecutor | undefined;
  readonly connections?: AppConnections | undefined;
  readonly onNotify: Notify;
}) {
  const { tab: wanted, seq } = resolveTabDeepLink(initialTab);
  const [tab, setTab] = usePlaceState<PlacesTab>('places', wanted ?? 'mcp');
  const [areSchedulesOff, setSchedulesOff] = useState(false);
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const { tellError } = useClientCalls(client, onNotify, () => setSchedulesOff(false));
  useEffect(() => {
    if (wanted) setTab(wanted);
  }, [wanted, seq]);

  const part = { client, call: callWithStepUp, isConnected: state.connection === 'connected', onNotify };
  const { projects } = state;
  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><Globe size={18} /> Places</h2>
          <div className="gv-muted">What GoodVibes is connected to, and from where you reach it.</div>
        </div>
        <div className="gv-row-wrap">
          {TABS.map(([id, label, Icon]) => (
            <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} aria-pressed={tab === id} onClick={() => setTab(id)}>
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      </div>
      {tab === 'mcp' && <McpServers {...part} projects={projects} activeCwd={activeCwd} />}
      {tab === 'secrets' && <SavedKeys {...part} />}
      {tab === 'schedules' && (areSchedulesOff ? (
        <SwitchedOff client={client} call={callWithStepUp} moduleId="mod-schedules" onOn={() => setSchedulesOff(false)} onError={tellError}>Schedules are switched off.</SwitchedOff>
      ) : (
        <SchedulesPanel
          client={client}
          isConnected={part.isConnected}
          projects={projects}
          activeProjectId={activeProjectId}
          fleet={state.fleet}
          onNotify={onNotify}
          onModuleOff={() => setSchedulesOff(true)}
        />
      ))}
      {tab === 'channels' && <Channels {...part} changes={state.channelChanges} projects={projects} />}
      {tab === 'remote' && <RemoteAccess {...part} changes={state.listChanges?.devices} onError={tellError} />}
      {tab === 'phone' && (
        <PhoneNodeView
          {...part}
          changes={state.listChanges?.devices}
          executor={phoneExecutor}
          isPrimaryHost={connections.activeEnvironmentId === undefined || connections.activeEnvironmentId === 'default'}
        />
      )}
      {tab === 'power' && (
        <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
          <PowerControls {...part} />
        </Suspense>
      )}
      {tab === 'infra' && <InfraView {...part} state={state} connections={connections} />}
      <StepUpVerificationModal open={pendingPrompt !== null} prompt={pendingPrompt} client={client} onCancel={handleCancel} onVerified={handleVerified} />
    </div>
  );
}
