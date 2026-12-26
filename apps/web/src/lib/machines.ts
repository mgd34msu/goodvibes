/** The user's other machines by name, for the places in the app where one is chosen or named. */
import { useMemo, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useReadingByItself, useReadings, type Reading, type WhyRead } from './readings.ts';
import { mayDoEverything, useRights } from './rights.ts';

interface ListedMachine {
  readonly id: string;
  readonly label: string;
  readonly online: boolean;
  readonly powerState?: string;
  readonly draining: boolean;
  /** Only said of the machines of the group. */
  readonly isConnected?: boolean;
}

export interface OtherMachine {
  readonly id: string;
  readonly name: string;
  /** Why nothing can be given to it now. */
  readonly state?: string | undefined;
}

export interface OtherMachines {
  readonly machines: readonly OtherMachine[];
  readonly reading: Reading | undefined;
  readonly load: (why?: WhyRead) => void;
  /** What to call a machine. One that is gone from the list has no name any more. */
  readonly nameOf: (id: string) => string;
}

const NONE: readonly OtherMachine[] = [];

/** In the order in which the service looks when it gives a reason (`whyNotFree`). */
function stateOf({ online, powerState, draining, isConnected }: ListedMachine): string | undefined {
  if (isConnected === false) return 'not connected';
  if (!online || powerState === 'sleeping') return 'off or asleep';
  return draining || powerState === 'battery-blocked' ? 'takes no new work' : undefined;
}

/**
 * Reads them when the screen comes up, and again whenever `changes` is another one. `isWanted` is false while nothing shows them.
 * There are none on a connection that may not do everything.
 */
export function useOtherMachines(client: GoodVibesClient | null, isConnected: boolean, changes: number | undefined, isWanted = true): OtherMachines {
  const [found, setFound] = useState<{ readonly client: GoodVibesClient | null; readonly machines: readonly OtherMachine[] }>();
  const { readings, read } = useReadings(client);
  const isEverythingHere = mayDoEverything(useRights());
  const load =(why?: WhyRead): void => {
    void read<{ nodes?: readonly ListedMachine[]; thisId?: string }>('machines', 'cluster.listNodes', {}, ({ nodes = [], thisId }) => {
      const machines = nodes.filter(({ id }) => id !== thisId).map((node) => ({ id: node.id, name: node.label, state: stateOf(node) }));
      setFound({ client, machines: machines.sort((a, b) => a.name.localeCompare(b.name)) });
    }, why);
  };
  useReadingByItself(client, isConnected && isWanted && isEverythingHere, changes, load);
  const machines = found?.client === client ? found.machines : NONE;
  const names = useMemo(() => new Map(machines.map(({ id, name }) => [id, name])), [machines]);
  return { machines, reading: readings['machines'], load, nameOf: (id) => names.get(id) ?? 'another machine' };
}
