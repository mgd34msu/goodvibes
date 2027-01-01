/** The models for agents: which ones, what each is good for, and another one. */
import { lazy, Suspense, useEffect, useState } from 'react';
import { nameOfProgram, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { AGENT_MODEL_WORDS as WORDS, agentModelName } from '@goodvibes/client-runtime/agent-list';
import { answeringPrograms, readAcpAgents } from '@goodvibes/client-runtime/voice-pipeline';
import type { ReasoningChoice } from '@goodvibes/contracts';
import { MAX_AGENT_MODEL_NOTE_CHARS, type AgentModel, type ListedAgentModel } from '@goodvibes/contracts/agent-models';
import { acpModel, acpSelection, programKey } from '@goodvibes/contracts/programs';
import { useAgentModels } from '../lib/agent-models.ts';
import { callOf } from '../lib/sequential-passkey.ts';
import { isRead } from '../lib/use-readings.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const ModelPicker = lazy(() => import('./ModelPicker.tsx').then((m) => ({ default: m.ModelPicker })));
const ProgramModelPicker = lazy(() => import('./ProgramModelPicker.tsx').then((m) => ({ default: m.ProgramModelPicker })));

const AN_AGENT = 'An agent';

function Note({ of, saved, isOff, onSave }: { readonly of: string; readonly saved: string; readonly isOff: boolean; readonly onSave: (note: string) => void }) {
  const [typed, setTyped] = useState<string>();
  const save = (): void => {
    if (typed !== undefined && typed.trim() !== saved) onSave(typed.trim());
    setTyped(undefined);
  };
  return (
    <form style={{ flex: '1 1 210px', minWidth: 0 }} onSubmit={(event) => { event.preventDefault(); save(); }}>
      <input
        className="gv-input"
        style={{ width: '100%' }}
        aria-label={`What ${of} is good for`}
        placeholder={WORDS.note}
        maxLength={MAX_AGENT_MODEL_NOTE_CHARS}
        disabled={isOff}
        value={typed ?? saved}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={save}
      />
    </form>
  );
}

export function AgentModels({ client, state, reasoningEffort, onChange, onError }: {
  readonly client: GoodVibesClient | null;
  readonly state: Pick<ClientRuntimeState, 'connection' | 'drivers' | 'listChanges'>;
  readonly reasoningEffort: ReasoningChoice;
  readonly onChange: (change: { readonly add?: AgentModel; readonly remove?: AgentModel }) => Promise<{ readonly models: readonly ListedAgentModel[] }>;
  readonly onError: (err: unknown) => void;
}) {
  const isConnected = state.connection === 'connected';
  const { models, reading, load, take } = useAgentModels(client, isConnected, state.listChanges?.agentModels);
  const [agents, setAgents] = useState<ReadonlyMap<string, string>>(new Map());
  const [chosen, setChosen] = useState('native');
  const [isOpen, setOpen] = useState(false);
  useEffect(() => {
    if (!client || !isConnected) return undefined;
    let isGone = false;
    // Without them only the agents over ACP can't be chosen
    readAcpAgents(callOf(client)).then((found) => { if (!isGone) setAgents(found); }, () => {});
    return () => { isGone = true; };
  }, [client, isConnected, state.drivers]);

  const programs = answeringPrograms(state.drivers, agents, {});
  const { key, program, name: programName } = programs.find((one) => one.key === chosen) ?? programs[0]!;
  const isOff = !client || !isConnected || !isRead(reading);
  const change = (what: Parameters<typeof onChange>[0]): void => {
    void onChange(what).then(({ models: now }) => take(now), (err: unknown) => {
      onError(err);
      load();
    });
  };
  const add = (model: string | undefined): void => {
    setOpen(false);
    const { driverId, acpAgentId } = program;
    change({ add: { driverId, model: acpAgentId ? acpModel(acpAgentId, model) : model } });
  };
  return (
    <div className="gv-card">
      <strong>{WORDS.title}</strong>
      <div className="gv-muted" style={{ fontSize: 12 }}>{WORDS.about}{isRead(reading) && models.length === 0 ? ` ${WORDS.none}` : ''}</div>
      {!isRead(reading) && <LoadStatusLine reading={reading} what="The models for agents" onLoad={() => load({ isByPerson: true })} />}
      {models.map((entry) => {
        const { driverId, model, note = '', canBeUsed } = entry;
        const name = agentModelName(entry);
        const { acpAgentId } = driverId === 'acp' ? acpSelection(model) : { acpAgentId: undefined };
        return (
          <div key={`${driverId}/${model ?? ''}`} className="gv-row-between" style={{ flexWrap: 'wrap' }}>
            <span style={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere' }}>
              {name} <span className="gv-muted">{(acpAgentId && agents.get(acpAgentId)) ?? nameOfProgram(driverId)}{canBeUsed ? '' : `, ${WORDS.notHere}`}</span>
            </span>
            <span className="gv-row" style={{ flex: '2 1 300px', minWidth: 0 }}>
              <Note of={name} saved={note} isOff={isOff} onSave={(next) => change({ add: { driverId, model, note: next } })} />
              <button type="button" className="gv-btn" disabled={isOff} aria-label={`Remove ${name} from the models for agents`} onClick={() => change({ remove: { driverId, model } })}>Remove</button>
            </span>
          </div>
        );
      })}
      <div className="gv-row">
        <select className="gv-select" style={{ minWidth: 0 }} aria-label="Program of another model for agents" disabled={isOff} value={key} onChange={(event) => setChosen(event.target.value)}>
          {programs.map((one) => <option key={one.key} value={one.key}>{one.name}</option>)}
        </select>
        <button type="button" className="gv-btn" disabled={isOff} onClick={() => setOpen(true)}>Add a Model</button>
      </div>
      {isOpen && (
        <Suspense fallback={null}>
          {program.driverId === 'native' ? (
            <ModelPicker open onClose={() => setOpen(false)} client={client} what={AN_AGENT} currentModel="" reasoningEffort={reasoningEffort} onSelectModel={add} />
          ) : (
            <ProgramModelPicker
              key={programKey(program.driverId, program.acpAgentId)}
              client={client}
              program={program}
              programName={programName}
              what={AN_AGENT}
              currentModel={undefined}
              onClose={() => setOpen(false)}
              onSelectModel={add}
              options={undefined}
              onChooseOption={() => {}}
            />
          )}
        </Suspense>
      )}
    </div>
  );
}
