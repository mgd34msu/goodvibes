/** The user's other machines by name, for the places in the app where one is chosen or named, and the agents that run without GoodVibes. */
import { useEffect, useMemo, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { otherMachinesOf, watchOutsideAgents, type ListedMachines, type OtherMachine } from '@goodvibes/client-runtime/agents-at-work';
import { useReadingByItself, useReadings, type Reading, type WhyRead } from './readings.ts';
import { mayDoEverything, useRights } from './rights.ts';

export interface OtherMachines {
  readonly machines: readonly OtherMachine[];
  readonly reading: Reading | undefined;
  readonly load: (why?: WhyRead) => void;
  /** What to call a machine. One that is gone from the list has no name any more. */
  readonly nameOf: (id: string) => string;
}

const NONE: readonly OtherMachine[] = [];

/**
 * Reads them when the screen comes up, and again whenever `changes` is another one. `isWanted` is false while nothing shows them.
 * There are none on a connection that may not do everything.
 */
export function useOtherMachines(client: GoodVibesClient | null, isConnected: boolean, changes: number | undefined, isWanted = true): OtherMachines {
  const [found, setFound] = useState<{ readonly client: GoodVibesClient | null; readonly machines: readonly OtherMachine[] }>();
  const { readings, read } = useReadings(client);
  const isEverythingHere = mayDoEverything(useRights());
  const load = (why?: WhyRead): void => {
    void read<ListedMachines>('machines', 'cluster.listNodes', {}, (listed) => setFound({ client, machines: otherMachinesOf(listed) }), why);
  };
  useReadingByItself(client, isConnected && isWanted && isEverythingHere, changes, load);
  const machines = found?.client === client ? found.machines : NONE;
  const names = useMemo(() => new Map(machines.map(({ id, name }) => [id, name])), [machines]);
  return { machines, reading: readings['machines'], load, nameOf: (id) => names.get(id) ?? 'another machine' };
}

/**
 * While the agents are on the screen, GoodVibes looks for those that were started without it on its computer. Not on a
 * connection that may not do everything, which isn't told of them.
 */
export function useOutsideAgents(client: GoodVibesClient | null, isConnected: boolean, isShown: boolean): void {
  const isEverythingHere = mayDoEverything(useRights());
  const isWanted = isConnected && isShown && isEverythingHere;
  useEffect(() => {
    if (!client || !isWanted) return undefined;
    let end: (() => void) | undefined;
    const onView = (): void => {
      if (!document.hidden) {
        end ??= watchOutsideAgents(client);
        return;
      }
      end?.();
      end = undefined;
    };
    onView();
    document.addEventListener('visibilitychange', onView);
    return () => {
      document.removeEventListener('visibilitychange', onView);
      end?.();
    };
  }, [client, isWanted]);
}
