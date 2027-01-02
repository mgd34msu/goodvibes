/** Which model answers in calls, for each program: the one of the chat, or one of its own. */
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { lastProgramModels, modelOptionsView } from '@goodvibes/client-runtime';
import {
  answeringLine,
  effortAsOption,
  otherAnswer,
  type AnsweringProgram,
} from '@goodvibes/client-runtime/voice-pipeline';
import type { AnsweringModels as Chosen } from '@goodvibes/contracts';
import { acpModel, acpSelection, findProgramModel, REASONING_CHOICES, type ProgramModels } from '@goodvibes/contracts/programs';
import { callOf } from '../lib/sequential-passkey.ts';
import { WithFullRights } from '../lib/rights.ts';
import type { ScreenPart } from '../lib/use-client-calls.ts';

const ModelPicker = lazy(() => import('./ModelPicker.tsx').then((m) => ({ default: m.ModelPicker })));
const ProgramModelPicker = lazy(() => import('./ProgramModelPicker.tsx').then((m) => ({ default: m.ProgramModelPicker })));

const IN_CALLS = 'In calls it';

interface AnsweringProps {
  readonly client: ScreenPart['client'];
  readonly isOff: boolean;
  readonly programs: readonly AnsweringProgram[];
  readonly value: Chosen;
  /** What answers without a choice here, in words. */
  readonly unset: string;
  readonly onChange: (value: Chosen) => void;
}

function Program({ client, isOff, of: { key, program, name }, value, unset, onChange }: Omit<AnsweringProps, 'programs'> & { readonly of: AnsweringProgram }) {
  const { driverId, acpAgentId } = program;
  const chosen = value[key];
  const [isOpen, setOpen] = useState(false);
  const [list, setList] = useState<ProgramModels>();
  const isOwn = driverId === 'native';
  /** Its last list is enough for a name; only for choosing the program itself may be asked. */
  const wants = isOwn ? undefined : isOpen ? 'options' : chosen?.model === undefined ? undefined : 'name';
  useEffect(() => {
    if (!client || !wants) return undefined;
    let isGone = false;
    const call = callOf(client);
    const read = wants === 'options'
      ? lastProgramModels(call, { driverId, acpAgentId })
      : call('drivers.models', { driverId, ...(acpAgentId ? { acpAgentId } : {}), saved: true }).then((answer) => answer as ProgramModels);
    // The picker says why a program gives no list. Until then a model goes by the name it is asked for with.
    read.then((next) => { if (!isGone) setList(next); }, () => {});
    return () => { isGone = true; };
  }, [client, wants, driverId, acpAgentId]);
  const nameOf = (model: string): string => findProgramModel(list?.models ?? [], model)?.displayName ?? acpSelection(model).model ?? model;
  const change = (next: Parameters<typeof otherAnswer>[2]): void => onChange(otherAnswer(value, key, next));
  const options = useMemo(() => modelOptionsView({
    list,
    conversation: { driverId, model: chosen?.model, options: effortAsOption(chosen?.effort) },
    programName: name,
  }), [list, driverId, chosen, name]);
  return (
    <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{name} <span className="gv-muted">{answeringLine(chosen, unset, nameOf)}</span></span>
      <WithFullRights><span className="gv-row">
        {chosen && <button type="button" className="gv-btn" disabled={isOff} aria-label={`${unset}, for ${name}`} onClick={() => onChange(otherAnswer(value, key, { model: undefined, effort: undefined }))}>{unset}</button>}
        <button type="button" className="gv-btn" disabled={isOff} aria-label={`Choose the model of ${name} for calls`} onClick={() => setOpen(true)}>Choose</button>
      </span></WithFullRights>
      {isOpen && (
        <Suspense fallback={null}>
          {isOwn ? (
            <ModelPicker
              open
              onClose={() => setOpen(false)}
              client={client}
              what={IN_CALLS}
              currentModel={chosen?.model ?? ''}
              reasoningEffort={REASONING_CHOICES.find((choice) => choice === chosen?.effort) ?? 'auto'}
              onSelectModel={(model) => change({ model })}
              onChangeReasoningEffort={(effort) => change({ effort: effort === 'auto' ? undefined : effort })}
            />
          ) : (
            <ProgramModelPicker
              client={client}
              program={program}
              programName={name}
              what={IN_CALLS}
              unset={unset}
              currentModel={chosen?.model}
              onClose={() => setOpen(false)}
              onSelectModel={(model) => change({ model: model !== undefined && acpAgentId ? acpModel(acpAgentId, model) : model })}
              options={options}
              onChooseOption={(_, effort) => change({ effort: effort ?? undefined })}
            />
          )}
        </Suspense>
      )}
    </div>
  );
}

export function CallModels({ programs, ...props }: AnsweringProps) {
  return programs.map((of) => <Program key={of.key} of={of} {...props} />);
}
