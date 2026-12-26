/** The sign-in of an MCP server in the list of servers: how it stands, and what there is to do about it. */
import { useEffect, useState } from 'react';
import { signInToMcpServer, signOutOfMcpServer, type GoodVibesClient } from '@goodvibes/client-runtime';
import { isSigningIn, mcpServerSignInLine, offersSignIn, type McpServerSignIn as SignInOfServer } from '@goodvibes/contracts/programs';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { isRemoteClient, programCallOf, SignInSteps, useSignInFlow } from './ProgramSignIn.tsx';

export function McpServerSignIn(props: {
  readonly client: GoodVibesClient;
  readonly server: SignInOfServer & { readonly id: string };
  /** The list has to be read again. */
  readonly onChanged: () => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, server, onChanged, onNotify } = props;
  const { id, signIn } = server;
  const call = programCallOf(client);
  const [isSigningOut, setSigningOut] = useState(false);
  const flow = useSignInFlow(client, (ended) => {
    if (ended.state === 'signed-in') onNotify(`Signed in to the MCP server "${id}".`, 'success');
    onChanged();
  });
  const isShown = isSigningIn({ signIn: flow.signIn });

  // One that was begun in another window, or before this screen was left.
  const runningId = signIn && isSigningIn(server) ? signIn.id : undefined;
  useEffect(() => {
    if (signIn && runningId && !flow.isStarting) flow.resume(signIn);
  }, [client, runningId, flow.isStarting]);

  const signOut = async (): Promise<void> => {
    setSigningOut(true);
    try {
      await signOutOfMcpServer(call, id);
      onNotify(`Signed out of the MCP server "${id}".`, 'info');
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    } finally {
      setSigningOut(false);
      onChanged();
    }
  };

  // That it needs a key is said above the field for one.
  const line = isShown || isSigningIn(server) || (server.needsKey && !offersSignIn(server)) ? undefined : mcpServerSignInLine(server);
  if (!line && !isShown && !flow.problem) return null;
  const hasFailed = signIn?.state === 'failed';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
      {line && (
        <div className="gv-row-wrap">
          {hasFailed && <span role="alert" style={{ color: 'var(--warn)', overflowWrap: 'anywhere' }}>{line}</span>}
          {offersSignIn(server) ? (
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={flow.isStarting}
              onClick={() => flow.begin(() => signInToMcpServer(call, id, isRemoteClient(client)))}
            >
              {flow.isStarting ? 'Starting…' : hasFailed ? 'Start again' : 'Sign in'}
            </button>
          ) : (
            <>
              <span className="gv-muted" role="status">{line}</span>
              <button type="button" className="gv-btn" disabled={isSigningOut} onClick={() => void signOut()}>
                {isSigningOut ? 'Signing out…' : 'Sign out'}
              </button>
            </>
          )}
        </div>
      )}
      <SignInSteps client={client} name={id} flow={flow} onNotify={onNotify} />
    </div>
  );
}
