/** Adds use of a model to the history that GoodVibes did not see itself. */
import { nameOfProgram, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { DRIVER_IDS, type DriverId } from '@goodvibes/contracts/programs';
import { usePlaceState } from '../lib/page-state.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Collapsible } from './Collapsible.tsx';
import { AS_TYPED, Field } from './FormField.tsx';

interface Typed {
  readonly sessionId: string;
  /** Those of the chat while they are missing. */
  readonly program?: DriverId | undefined;
  readonly model?: string | undefined;
  readonly sent: string;
  readonly received: string;
}

const NOTHING: Typed = { sessionId: '', sent: '', received: '' };

const isCount = (typed: string): boolean => /^\d+$/.test(typed.trim());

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
  const program = typed.program ?? chat?.driverId ?? 'native';
  const model = (typed.model ?? chat?.model ?? '').trim();
  const change = (part: Partial<Typed>): void => setTyped((before) => ({ ...before, ...part }));

  return (
    <Collapsible name="usage.byHand" className="gv-card" title="Add use that GoodVibes did not see">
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
        <Field label="Tokens sent">
          <input className="gv-input" type="number" min={0} value={typed.sent} onChange={(event) => change({ sent: event.target.value })} />
        </Field>
        <Field label="Tokens received">
          <input className="gv-input" type="number" min={0} value={typed.received} onChange={(event) => change({ received: event.target.value })} />
        </Field>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          style={{ alignSelf: 'flex-start' }}
          disabled={isBusy || !isConnected || !chat || !model || !isCount(typed.sent) || !isCount(typed.received)}
          onClick={() => void act(async () => {
            await call('observe.recordUsage', {
              sessionId: typed.sessionId, driverId: program, model, inputTokens: Number(typed.sent), outputTokens: Number(typed.received),
            });
            setTyped((now) => (now === typed ? NOTHING : now));
            return `Added to the use of "${chat?.title ?? ''}".`;
          })}
        >
          Add it
        </button>
      </div>
    </Collapsible>
  );
}
