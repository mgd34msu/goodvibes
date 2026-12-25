/** What the user can do about an MCP server of an outside program that needs a sign-in, below the line that says so. */
import { useState } from 'react';
import { chooseForProgramServer, signInToProgramServer, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  isSameServer,
  isSignInOver,
  PROGRAM_NAMES,
  programServerActions,
  programServerNote,
  type ProgramServerAction,
  type ProgramServerRef,
} from '@goodvibes/contracts/programs';
import { useClientStore, type ClientStore } from '../lib/client-store.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { isRemoteClient, programCallOf, SignInSteps, useSignInFlow } from './ProgramSignIn.tsx';

export function ProgramServerActions(props: {
  readonly client: GoodVibesClient;
  readonly store: ClientStore;
  readonly sessionId: string;
  readonly server: ProgramServerRef;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, store, sessionId, server, onNotify } = props;
  const call = programCallOf(client);
  const [isChoosing, setChoosing] = useState(false);
  const known = useClientStore(store, (state) => state.programServers?.find((other) => isSameServer(other, server)));
  const flow = useSignInFlow(client, (ended) => {
    if (ended.state === 'signed-in') onNotify(`Signed in to the MCP server "${server.name}".`, 'success');
  });

  const act = async ({ id }: ProgramServerAction): Promise<void> => {
    if (id === 'sign-in') {
      flow.begin(() => signInToProgramServer(call, sessionId, server, isRemoteClient(client)));
      return;
    }
    setChoosing(true);
    try {
      await chooseForProgramServer(call, server, id);
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    } finally {
      setChoosing(false);
    }
  };

  const program = PROGRAM_NAMES[server.driverId];
  const note = programServerNote(known, program);
  const isRunning = flow.signIn !== undefined && !isSignInOver(flow.signIn);
  const actions = isRunning ? [] : programServerActions(server, known);
  const canSignIn = actions.some(({ id }) => id === 'sign-in');
  const failure = canSignIn && flow.signIn?.state === 'failed' ? flow.signIn.error ?? 'The sign-in did not succeed.' : undefined;
  return (
    <div className="gv-tool-detail" style={{ fontSize: 12 }}>
      {note && <span className="gv-muted" role="status">{note}</span>}
      {failure && <span role="alert" style={{ color: 'var(--warn)' }}>{failure}</span>}
      {actions.length > 0 && (
        <div className="gv-row-wrap">
          {actions.map((action) => (
            <button
              key={action.id}
              type="button"
              className={`gv-btn ${action.id === 'sign-in' ? 'gv-btn-accent' : ''}`}
              disabled={isChoosing || flow.isStarting}
              onClick={() => void act(action)}
            >
              {action.id === 'sign-in' && flow.isStarting ? 'Starting…' : action.id === 'sign-in' && failure ? 'Start again' : action.label}
            </button>
          ))}
        </div>
      )}
      {(isRunning || canSignIn) && <SignInSteps client={client} name={program} flow={flow} onNotify={onNotify} />}
    </div>
  );
}
