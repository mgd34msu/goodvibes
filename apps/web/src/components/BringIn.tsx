/** Brings what an agent has done in its copy of the project into the project, and asks whose files count where that is open. */
import { useState } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { BRING_IN_WORDS, bringIn, type WhoseFiles } from '@goodvibes/client-runtime/agent-copies';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';

/** For a row of buttons. What came of it, and the choice then, come below the others in it. */
export function BringIn({ client, call, sessionId, title, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly call: ProgramRpcCall;
  readonly sessionId: string;
  /** What the agent is called. */
  readonly title: string;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  const [open, setOpen] = useState<{ readonly text: string; readonly canChoose: boolean }>();
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !isConnected;
  const bring = (conflicts?: WhoseFiles): void => void act(async () => {
    const { ok, text, conflicts: left } = await bringIn(call, sessionId, conflicts);
    setOpen(ok ? undefined : { text, canChoose: left.length > 0 });
    return ok ? text : { said: `Nothing was brought in from “${title}”.`, isPartly: true };
  });
  return (
    <>
      <button type="button" className="gv-btn" disabled={isOff} onClick={() => bring()}>
        {isBusy ? `${BRING_IN_WORDS.doing}…` : 'Bring Into the Project'}
      </button>
      {open && <div role="status" style={{ flexBasis: '100%', fontSize: 12, overflowWrap: 'anywhere' }}>{open.text}</div>}
      {open?.canChoose && (['project', 'agent'] as const).map((whose) => (
        <button key={whose} type="button" className="gv-btn" disabled={isOff} onClick={() => bring(whose)}>
          {whose === 'project' ? 'Take the Project\'s Files' : 'Take the Agent\'s Files'}
        </button>
      ))}
    </>
  );
}
