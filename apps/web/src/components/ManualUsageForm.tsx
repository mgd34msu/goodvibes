/** Adds use of a model to the history that GoodVibes did not see itself. */
import { nameOfProgram, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { addUse, NO_USE, typedUseOf, USE_BY_HAND_WORDS as WORDS, type TypedUse } from '@goodvibes/client-runtime/measurements';
import type { SessionRecord } from '@goodvibes/contracts';
import { DRIVER_IDS } from '@goodvibes/contracts/programs';
import { usePlaceState } from '../lib/page-state.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Collapsible } from './Collapsible.tsx';
import { AS_TYPED, Field } from './FormField.tsx';

interface Typed extends TypedUse {
  readonly sessionId: string;
}

const NOTHING: Typed = { ...NO_USE, sessionId: '' };

export function ManualUsageForm({ client, call, isConnected, sessions, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly sessions: readonly SessionRecord[];
  readonly onNotify: Notify;
}) {
  const [typed, setTyped] = usePlaceState('typed.usage.byHand', NOTHING);
  const { act, isBusy } = useAct(client, onNotify, () => setTyped(NOTHING));
  const chat = sessions.find(({ id }) => id === typed.sessionId);
  const { program, isComplete } = typedUseOf(typed, chat);
  const change = (part: Partial<Typed>): void => setTyped((before) => ({ ...before, ...part }));

  return (
    <Collapsible name="usage.byHand" className="gv-card" title={WORDS.title}>
      <div className="gv-dest-stack" style={{ gap: 8, marginTop: 8 }}>
        <Field label="Chat">
          <select className="gv-select" value={typed.sessionId} onChange={(event) => setTyped({ ...typed, sessionId: event.target.value, program: undefined, model: undefined })}>
            <option value="">Choose a chat</option>
            {sessions.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
          </select>
        </Field>
        <Field label="Program">
          <select className="gv-select" value={program} onChange={(event) => change({ program: DRIVER_IDS.find((id) => id === event.target.value) })}>
            {DRIVER_IDS.map((id) => <option key={id} value={id}>{nameOfProgram(id)}</option>)}
          </select>
        </Field>
        <Field label="Model">
          <input {...AS_TYPED} className="gv-input gv-mono" value={typed.model ?? chat?.model ?? ''} onChange={(event) => change({ model: event.target.value })} />
        </Field>
        <Field label={WORDS.sent}>
          <input className="gv-input" type="number" min={0} value={typed.sent} onChange={(event) => change({ sent: event.target.value })} />
        </Field>
        <Field label={WORDS.received}>
          <input className="gv-input" type="number" min={0} value={typed.received} onChange={(event) => change({ received: event.target.value })} />
        </Field>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          style={{ alignSelf: 'flex-start' }}
          disabled={isBusy || !isConnected || !chat || !isComplete}
          onClick={() => chat && void act(async () => {
            const said = await addUse(call, typed, chat);
            setTyped((now) => (now === typed ? NOTHING : now));
            return said;
          })}
        >
          {WORDS.add}
        </button>
      </div>
    </Collapsible>
  );
}
