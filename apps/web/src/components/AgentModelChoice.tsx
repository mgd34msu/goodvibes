/** The model of a new agent: one the user has chosen for agents, the default one of its program, or any other. */
import { lazy, Suspense, useState } from 'react';
import { nameOfProgram, type GoodVibesClient } from '@goodvibes/client-runtime';
import { AGENT_MODEL_WORDS as WORDS, agentModelName } from '@goodvibes/client-runtime/agents-at-work';
import type { DriverId, ReasoningChoice } from '@goodvibes/contracts';
import type { ListedAgentModel } from '@goodvibes/contracts/agent-models';

const ModelPicker = lazy(() => import('./ModelPicker.tsx').then((m) => ({ default: m.ModelPicker })));
const ProgramModelPicker = lazy(() => import('./ProgramModelPicker.tsx').then((m) => ({ default: m.ProgramModelPicker })));

const ANOTHER = '…';
const THE_AGENT = 'The new agent';

export function AgentModelChoice({ client, models, driverId, model, reasoningEffort, onChange }: {
  readonly client: GoodVibesClient | null;
  readonly models: readonly ListedAgentModel[];
  readonly driverId: DriverId;
  readonly model: string | undefined;
  readonly reasoningEffort: ReasoningChoice;
  readonly onChange: (model: string | undefined) => void;
}) {
  const [isOpen, setOpen] = useState(false);
  const ofProgram = models.filter((one) => one.driverId === driverId && one.model !== undefined);
  const select = (next: string | undefined): void => {
    setOpen(false);
    onChange(next);
  };
  return (
    <>
      <select
        className="gv-select"
        style={{ minWidth: 0 }}
        aria-label="Model of the new agent"
        value={model ?? ''}
        onChange={({ target }) => {
          if (target.value === ANOTHER) setOpen(true);
          else onChange(target.value || undefined);
        }}
      >
        {ofProgram.map((one) => <option key={one.model} value={one.model}>{agentModelName(one)}</option>)}
        <option value="">{WORDS.usual}</option>
        {model !== undefined && !ofProgram.some((one) => one.model === model) && <option value={model}>{agentModelName({ driverId, model, canBeUsed: true })}</option>}
        {/* Each ACP agent has models of its own */}
        {driverId !== 'acp' && <option value={ANOTHER}>Another model…</option>}
      </select>
      {isOpen && (
        <Suspense fallback={null}>
          {driverId === 'native' ? (
            <ModelPicker open onClose={() => setOpen(false)} client={client} what={THE_AGENT} currentModel={model ?? ''} reasoningEffort={reasoningEffort} onSelectModel={select} />
          ) : (
            <ProgramModelPicker
              client={client}
              program={{ driverId }}
              programName={nameOfProgram(driverId)}
              what={THE_AGENT}
              currentModel={model}
              onClose={() => setOpen(false)}
              onSelectModel={select}
              options={undefined}
              onChooseOption={() => {}}
            />
          )}
        </Suspense>
      )}
    </>
  );
}
