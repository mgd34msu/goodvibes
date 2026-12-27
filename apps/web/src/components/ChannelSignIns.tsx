/** The sign-ins of the messaging services whose channels need one of their own. */
import { CHANNEL_SIGN_INS, saveChannelSignIn, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-place.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { SignInForm } from './SignInForm.tsx';
import { Tab } from './Tab.tsx';

export function ChannelSignIns({ client, call, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly onNotify: Notify;
}) {
  const { act, isBusy } = useAct(client, onNotify);
  const [kind, setKind] = usePlaceState('channels.signIn', CHANNEL_SIGN_INS[0]?.kind);
  const chosen = CHANNEL_SIGN_INS.find((signIn) => signIn.kind === kind);
  if (!chosen) return null;
  const { name } = chosen;
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
      <div className="gv-row-between">
        <strong>Sign-in for {name}</strong>
        <select aria-label="Messaging service" className="gv-select" value={kind} onChange={(event) => setKind(event.target.value)}>
          {CHANNEL_SIGN_INS.map((signIn) => <option key={signIn.kind} value={signIn.kind}>{signIn.name}</option>)}
        </select>
      </div>
      <span className="gv-muted" style={{ fontSize: 12 }}>
        Your channels at {name} use it. It is kept encrypted.
      </span>
      {CHANNEL_SIGN_INS.map((signIn) => (
        <Tab key={signIn.kind} id={signIn.kind} shown={kind}>
          <SignInForm
            fields={signIn.fields}
            isBusy={isBusy}
            onSave={(typed) => act(async () => {
              await saveChannelSignIn(call, signIn, typed);
              return `Saved the sign-in for ${signIn.name}.`;
            })}
          />
        </Tab>
      ))}
    </div>
  );
}
