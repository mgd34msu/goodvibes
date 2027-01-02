/** The folders the agent of a chat may work in: the chat's own one, and those that were added to it. */
import { useState, type ReactNode } from 'react';
import { FolderGit2, Plus } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { BRING_IN } from '@goodvibes/client-runtime/agent-copies';
import { mayCall, PROGRAM_NAMES, worksInCopy, type SessionRecord } from '@goodvibes/contracts';
import { usePlaceState } from '../lib/page-state.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useRights } from '../lib/rights.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { BringIn } from './BringIn.tsx';
import { AS_TYPED } from './FormField.tsx';

const SMALL = { fontSize: 12 } as const;

export function ChatFolders({ client, call, isConnected, session, onNotify, children }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly session: SessionRecord;
  readonly onNotify: Notify;
  /** What is said of the project's folder. */
  readonly children?: ReactNode;
}) {
  const { id: sessionId, driverId, workspaceRoots = [], status } = session;
  const [path, setPath] = useState('');
  const [isReadOnly, setReadOnly] = usePlaceState(`typed.chat.readOnly ${sessionId}`, false);
  const { act, isBusy } = useAct(client, onNotify);
  const rights = useRights();
  const isOff = isBusy || !isConnected || status === 'closed';
  // Another program decides for itself what it changes: the mark is only passed to it.
  const readOnlyHelp = driverId === 'native'
    ? undefined
    : `Passed to ${PROGRAM_NAMES[driverId]} as an instruction. ${PROGRAM_NAMES[driverId].replace(/^the /, 'The ')} decides.`;

  const change = (method: string, params: Record<string, unknown>, said: string): Promise<boolean> => act(async () => {
    await call(method, { sessionId, ...params });
    await client?.loadSessionDetail(sessionId);
    return said;
  });
  const add = async (): Promise<void> => {
    const wanted = path.trim();
    const emptied = emptiedSince();
    const isAdded = await change('session.workspace.attach', { path: wanted, ...(isReadOnly ? { readOnly: true } : {}) }, `Added ${wanted}.`);
    if (isAdded) setPath(emptied(path));
  };

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }} data-testid="chat-folders">
      <strong className="gv-row"><FolderGit2 size={13} /> Folders</strong>
      {children}
      {workspaceRoots.map((root) => (
        <div key={root.path} className="gv-row-between" style={SMALL}>
          <span className="gv-row-wrap" style={{ minWidth: 0, gap: 6 }}>
            <code className="gv-mono" style={{ overflowWrap: 'anywhere' }}>{root.path}</code>
            {root.role === 'primary' && <span className="gv-pill">the chat&apos;s own</span>}
            {root.readOnly && <span className="gv-pill" title={readOnlyHelp}>read-only</span>}
            {root.branchName && <span className="gv-pill">{root.branchName}</span>}
          </span>
          {root.role !== 'primary' && (
            <button
              type="button"
              className="gv-btn"
              disabled={isOff}
              aria-label={`Take ${root.path} away from this chat`}
              onClick={() => void change('session.workspace.detach', { path: root.path }, `${root.path} is no longer part of this chat. The folder stays as it is.`)}
            >
              Take away
            </button>
          )}
        </div>
      ))}
      {worksInCopy(session) && mayCall(rights, BRING_IN) && (
        <div className="gv-row-wrap" style={SMALL}>
          <span>This agent works in a copy of the project.</span>
          <BringIn client={client} call={call} sessionId={sessionId} title={session.title} isConnected={isConnected} onNotify={onNotify} />
        </div>
      )}
      <div className="gv-row-wrap">
        <input
          {...AS_TYPED}
          className="gv-input gv-mono"
          style={{ flex: '1 1 180px', minWidth: 0 }}
          aria-label="Another folder for this chat"
          placeholder="Another folder"
          value={path}
          onChange={(event) => setPath(event.target.value)}
        />
        <label className="gv-check-label" title={readOnlyHelp}>
          <input type="checkbox" checked={isReadOnly} onChange={(event) => setReadOnly(event.target.checked)} />
          Read-only
        </label>
        <button type="button" className="gv-btn gv-btn-accent" disabled={isOff || !path.trim()} onClick={() => void add()}>
          <Plus size={12} /> Add it
        </button>
      </div>
    </div>
  );
}
