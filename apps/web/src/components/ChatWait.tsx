/** What a chat waits for, going on with it at once, and sending a signal by hand. */
import { useState } from 'react';
import { PauseCircle, Send } from 'lucide-react';
import { goOnNow, waitText, type GoodVibesClient, type ProgramRpcCall, type SessionSignalSummary, type SessionSuspensionSummary } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Collapsible } from './Collapsible.tsx';
import { AS_TYPED, Field } from './FormField.tsx';

const SMALL = { fontSize: 12 } as const;

export function ChatWait({ client, call, isConnected, session, wait, lastSignal, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly session: SessionRecord;
  readonly wait: SessionSuspensionSummary | undefined;
  readonly lastSignal: SessionSignalSummary | undefined;
  readonly onNotify: Notify;
}) {
  const [name, setName] = useState('');
  const [data, setData] = useState('');
  const { act, isBusy } = useAct(client, onNotify);
  const isWaiting = session.status === 'suspended' || wait !== undefined;
  const isOff = isBusy || !isConnected || session.status === 'closed';

  const signal = (signalName: string, payload: unknown): Promise<boolean> => act(async () => {
    const { resumed } = await call('session.signal', { sessionId: session.id, signalName, payload }) as { readonly resumed: boolean };
    return resumed ? 'The chat goes on.' : `Sent. Nothing in this chat waited for "${signalName}".`;
  });
  const send = async (): Promise<void> => {
    let payload: unknown = {};
    if (data.trim()) {
      try {
        payload = JSON.parse(data) as unknown;
      } catch (err) {
        onNotify(`What goes with the signal is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, 'error');
        return;
      }
    }
    const emptied = emptiedSince();
    if (!await signal(name.trim(), payload)) return;
    setName(emptied(name));
    setData(emptied(data));
  };

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }} data-testid="chat-wait">
      <strong className="gv-row"><PauseCircle size={13} /> Waiting</strong>
      {isWaiting ? (
        <div className="gv-banner-warn gv-row-between" style={{ ...SMALL, flexWrap: 'wrap' }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {waitText(wait ?? {})}
          </span>
          <button type="button" className="gv-btn" disabled={isOff} onClick={() => void act(() => goOnNow(call, session.id, wait))}>Go on now</button>
        </div>
      ) : (
        <div className="gv-muted" style={SMALL}>This chat waits for nothing.</div>
      )}
      {lastSignal && <div className="gv-muted" style={SMALL}>The last signal was &quot;{lastSignal.signalName}&quot;.</div>}
      <Collapsible name={`chat.signal ${session.id}`} title="Send a signal by hand">
        <div className="gv-dest-stack" style={{ marginTop: 8, gap: 8 }}>
          <Field label="Name">
            <input {...AS_TYPED} className="gv-input" placeholder="deploy-approved" value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label="What goes with it, as JSON (if you like)">
            <textarea {...AS_TYPED} className="gv-input gv-mono" rows={2} placeholder='{"approved": true}' value={data} onChange={(event) => setData(event.target.value)} />
          </Field>
          <span>
            <button type="button" className="gv-btn gv-btn-accent" disabled={isOff || !name.trim()} onClick={() => void send()}>
              <Send size={12} /> Send it
            </button>
          </span>
        </div>
      </Collapsible>
    </div>
  );
}
