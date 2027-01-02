/** What can be done with the open chat as a whole, and the rooms. */
import { useRef } from 'react';
import { ArrowRightLeft, GitBranch, Layers, Link2, Users } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { mayCall } from '@goodvibes/contracts';
import { usePlaceState } from '../lib/page-state.ts';
import { mayDoEverything } from '../lib/rights.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import type { WayIn } from '../lib/work-deeplink.ts';
import { ChatBranches } from './ChatBranches.tsx';
import { ContextEdits, ShortenChat } from './ChatContext.tsx';
import { ChatFolders } from './ChatFolders.tsx';
import { ChatMove } from './ChatMove.tsx';
import { ChatWait } from './ChatWait.tsx';
import { FolderTrust, type DecideTrust } from './FolderTrust.tsx';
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

export function SessionOpsPanel({ client, state, activeSessionId, trustChanges = 0, onDecideTrust, onSelectSession, onOpenWayIn, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly state: Pick<ClientRuntimeState, 'connection' | 'rights' | 'projects' | 'sessions' | 'drivers' | 'suspendedBySession' | 'lastSignalBySession' | 'listChanges' | 'roomChanges'>;
  readonly activeSessionId?: string | undefined;
  /** Goes up when the user has decided whether they trust a folder. */
  readonly trustChanges?: number | undefined;
  readonly onDecideTrust?: DecideTrust | undefined;
  readonly onSelectSession?: ((sessionId: string) => void) | undefined;
  readonly onOpenWayIn?: ((page: WayIn) => void) | undefined;
  readonly onNotify: Notify;
}) {
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [wantedTab, setTab] = usePlaceState<(typeof TABS)[number][0]>('chat.tools', 'chat');
  const tabs = TABS.filter(([id]) =>
    id === 'move' ? mayDoEverything(state.rights) : id !== 'links' || mayCall(state.rights, 'share.list'));
  const tab = tabs.some(([id]) => id === wantedTab) ? wantedTab : 'chat';
  const isConnected = state.connection === 'connected';
  const session = state.sessions.find(({ id }) => id === activeSessionId);
  // The assistant's folder is GoodVibes' own
  const folder = state.projects.find(({ id, assistant }) => id === session?.projectId && !assistant)?.path;
  const all = { client, call: callWithStepUp, isConnected, onNotify };
  /** The chats for which something was typed or pressed here. It stays with each of them while another one is open, and never goes there. */
  const begun = useRef(new Set<string>());
  const noteBegun = (): void => { if (session) begun.current.add(session.id); };
  const others = [...begun.current].filter((id) => id !== session?.id && state.sessions.some((one) => one.id === id));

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
      {[...others, ...(session ? [session.id] : [])].map((id) => (
        <Tab key={id} id={id} shown={session?.id}>
          {session && (
            <div className="gv-dest-stack" style={tab === 'rooms' ? { display: 'none' } : undefined} onInput={noteBegun} onClick={noteBegun}>
              <Tab id="chat" shown={tab}>
                <ShortenChat {...all} session={session} />
                <ChatWait {...all} session={session} wait={state.suspendedBySession?.[session.id]} lastSignal={state.lastSignalBySession?.[session.id]} />
                <ChatFolders {...all} session={session}>
                  {folder && onDecideTrust && mayDoEverything(state.rights) && (
                    <FolderTrust client={client} isConnected={isConnected} folder={folder} changes={trustChanges} onDecide={onDecideTrust} />
                  )}
                </ChatFolders>
                {session.driverId === 'native' && <ContextEdits {...all} session={session} />}
              </Tab>
              <Tab id="branches" shown={tab}><ChatBranches {...all} session={session} /></Tab>
              <Tab id="move" shown={tab}><ChatMove {...all} changes={state.listChanges?.linkedComputers} session={session} onOpenLinks={onOpenWayIn && (() => onOpenWayIn('links'))} /></Tab>
              <Tab id="links" shown={tab}><ShareLinks {...all} session={session} /></Tab>
            </div>
          )}
        </Tab>
      ))}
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
