/** The models the user has chosen for agents, for the settings and for the form of a new agent. */
import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { ListedAgentModel } from '@goodvibes/contracts/agent-models';
import { useReadingByItself, useReadings, type Reading, type WhyRead } from './use-readings.ts';
import { mayDoEverything, useRights } from './rights.ts';

const NONE: readonly ListedAgentModel[] = [];

/** Reads them when the screen comes up, and again whenever `changes` is another one. There are none on a connection that may not do everything. */
export function useAgentModels(client: GoodVibesClient | null, isConnected: boolean, changes: number | undefined, isWanted = true): {
  readonly models: readonly ListedAgentModel[];
  readonly reading: Reading | undefined;
  readonly load: (why?: WhyRead) => void;
  /** What a change has given back. */
  readonly take: (models: readonly ListedAgentModel[]) => void;
} {
  const [found, setFound] = useState<{ readonly client: GoodVibesClient | null; readonly models: readonly ListedAgentModel[] }>();
  const { readings, read } = useReadings(client);
  const isEverythingHere = mayDoEverything(useRights());
  const take = (models: readonly ListedAgentModel[]): void => setFound({ client, models });
  const load = (why?: WhyRead): void => {
    void read<{ readonly models: readonly ListedAgentModel[] }>('agentModels', 'agents.models', {}, ({ models }) => take(models), why);
  };
  useReadingByItself(client, isConnected && isWanted && isEverythingHere, changes, load);
  return { models: found?.client === client ? found.models : NONE, reading: readings['agentModels'], load, take };
}
