/** The model that every new chat and agent begins with, for the program that answers in them. */
import { lazy, Suspense, useEffect, useState } from 'react';
import { lastProgramModels, nameOfProgram, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { DriverId, ReasoningChoice } from '@goodvibes/contracts';
import { acpSelection, findProgramModel, modelSettingKey, type ProgramModels } from '@goodvibes/contracts/programs';
import { callOf } from '../lib/sequential-passkey.ts';
import { useReadings, type WhyRead } from '../lib/use-readings.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const ModelPicker = lazy(() => import('./ModelPicker.tsx').then((m) => ({ default: m.ModelPicker })));
const ProgramModelPicker = lazy(() => import('./ProgramModelPicker.tsx').then((m) => ({ default: m.ProgramModelPicker })));

const NEW_ONE = 'A new chat';

export function DefaultModel({ client, isConnected, driverId, reasoningEffort, onSet, onError }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly driverId: DriverId;
  readonly reasoningEffort: ReasoningChoice;
  readonly onSet: (key: string, value: string | null) => Promise<unknown>;
  readonly onError: (err: unknown) => void;
}) {
  const key = modelSettingKey(driverId);
  const { readings, read } = useReadings(client);
  /** `model` is missing when none is set. */
  const [stored, setStored] = useState<{ readonly key: string; readonly model: string | undefined }>();
  const [list, setList] = useState<{ readonly driverId: DriverId; readonly models: ProgramModels }>();
  const [isOpen, setOpen] = useState(false);
  const isOwn = driverId === 'native';
  const name = nameOfProgram(driverId);
  const unset = isOwn ? 'Automatic' : `${name}'s own default`;

  const load = (why?: WhyRead): void => {
    void read<{ readonly value?: unknown }>(key, 'settings.get', { key }, ({ value }) => {
      setStored({ key, model: typeof value === 'string' && value !== '' ? value : undefined });
    }, why);
  };
  useEffect(() => {
    if (!client || !isConnected) return undefined;
    load();
    // A model picked in a chat becomes this one
    return client.subscribeEvents(({ event }) => { if (event.type === 'settings.updated') load(); });
  }, [client, isConnected, key]);

  const model = stored?.key === key ? stored.model : undefined;
  const wantsNames = !isOwn && model !== undefined;
  useEffect(() => {
    if (!client || !isConnected || !wantsNames) return undefined;
    let isGone = false;
    // Until then, and when the program gives no list, the model goes by its id
    lastProgramModels(callOf(client), { driverId }).then((models) => { if (!isGone) setList({ driverId, models }); }, () => {});
    return () => { isGone = true; };
  }, [client, isConnected, wantsNames, driverId]);
  const shown = model && (findProgramModel(list?.driverId === driverId ? list.models.models : [], model)?.displayName ?? acpSelection(model).model ?? model);

  const change = (next: string | undefined): void => {
    setStored({ key, model: next });
    void onSet(key, next ?? null).catch((err: unknown) => {
      onError(err);
      load();
    });
  };
  const isOff = !client || !isConnected || stored?.key !== key;
  const reading = readings[key];
  return (
    <>
      <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>Model {stored?.key === key && <span className="gv-muted">{shown ?? unset}</span>}</span>
        <span className="gv-row">
          {model !== undefined && <button type="button" className="gv-btn" disabled={isOff} aria-label={`${unset}, for new chats and agents`} onClick={() => change(undefined)}>{unset}</button>}
          <button type="button" className="gv-btn" disabled={isOff} aria-label="Choose the model for new chats and agents" onClick={() => setOpen(true)}>Choose</button>
        </span>
      </div>
      {reading && <LoadStatusLine reading={reading} what="The settings for new chats" onLoad={() => load({ isByPerson: true })} />}
      {isOpen && (
        <Suspense fallback={null}>
          {isOwn ? (
            <ModelPicker open onClose={() => setOpen(false)} client={client} what={NEW_ONE} currentModel={model ?? ''} reasoningEffort={reasoningEffort} onSelectModel={change} />
          ) : (
            <ProgramModelPicker
              client={client}
              program={{ driverId }}
              programName={name}
              what={NEW_ONE}
              currentModel={model}
              onClose={() => setOpen(false)}
              onSelectModel={change}
              options={undefined}
              onChooseOption={() => {}}
            />
          )}
        </Suspense>
      )}
    </>
  );
}
