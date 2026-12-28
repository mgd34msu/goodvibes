/** What can be done with the open chat as a whole, and the rooms. */
import { ArrowRightLeft, GitBranch, Layers, Link2, Users } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { mayCall } from '@goodvibes/contracts';
import { usePlaceState } from '../lib/page-place.ts';
import { mayDoEverything } from '../lib/rights.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { ChatBranches } from './ChatBranches.tsx';
import { ContextEdits, ShortenChat } from './ChatContext.tsx';
import { ChatFolders } from './ChatFolders.tsx';
import { ChatMove } from './ChatMove.tsx';
import { ChatWait } from './ChatWait.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';
import { Rooms } from './Rooms.tsx';
import { ShareLinks } from './ShareLinks.tsx';
import { Tab } from './Tab.tsx';

const TABS = [
  ['chat', 'This chat', Layers],
  ['branches', 'Branches', GitBranch],
  ['move', 'Move', ArrowRightLeft],
  ['links', 'Links', Link2],
  ['rooms', 'Rooms', Users],
] as const;

export function SessionOpsPanel({ client, state, activeSessionId, onSelectSession, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly state: Pick<ClientRuntimeState, 'connection' | 'rights' | 'projects' | 'sessions' | 'drivers' | 'suspendedBySession' | 'lastSignalBySession' | 'listChanges' | 'roomChanges'>;
  readonly activeSessionId?: string | undefined;
  readonly onSelectSession?: ((sessionId: string) => void) | undefined;
  readonly onNotify: Notify;
}) {
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [wantedTab, setTab] = usePlaceState<(typeof TABS)[number][0]>('chat.tools', 'chat');
  const tabs = TABS.filter(([id]) =>
    id === 'move' ? mayDoEverything(state.rights) : id !== 'links' || mayCall(state.rights, 'share.list'));
  const tab = tabs.some(([id]) => id === wantedTab) ? wantedTab : 'chat';
  const isConnected = state.connection === 'connected';
  const session = state.sessions.find(({ id }) => id === activeSessionId);
  const all = { client, call: callWithStepUp, isConnected, onNotify };

  return (
    <div className="gv-dest-stack" data-testid="session-ops-panel">
      <div className="gv-row-wrap" style={{ gap: 6 }}>
        {tabs.map(([id, label, Icon]) => (
          <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} aria-pressed={tab === id} onClick={() => setTab(id)}>
            <Icon size={12} /> {label}
          </button>
        ))}
      </div>
      {tab !== 'rooms' && !session && <div className="gv-card gv-muted">Open a chat first.</div>}
      {/* What is typed for one chat never goes to another. */}
      {session && (
        <div key={session.id} className="gv-dest-stack" style={tab === 'rooms' ? { display: 'none' } : undefined}>
          <Tab id="chat" shown={tab}>
            <ShortenChat {...all} session={session} />
            <ChatWait {...all} session={session} wait={state.suspendedBySession?.[session.id]} lastSignal={state.lastSignalBySession?.[session.id]} />
            <ChatFolders {...all} session={session} />
            {session.driverId === 'native' && <ContextEdits {...all} session={session} />}
          </Tab>
          <Tab id="branches" shown={tab}><ChatBranches {...all} session={session} /></Tab>
          <Tab id="move" shown={tab}><ChatMove {...all} changes={state.listChanges?.linkedComputers} session={session} /></Tab>
          <Tab id="links" shown={tab}><ShareLinks {...all} session={session} /></Tab>
        </div>
      )}
      <Tab id="rooms" shown={tab}><Rooms {...all} changes={state.roomChanges} projects={state.projects} drivers={state.drivers} projectId={session?.projectId} onSelectSession={onSelectSession} /></Tab>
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
